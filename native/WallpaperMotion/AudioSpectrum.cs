using NAudio.CoreAudioApi;
using NAudio.Dsp;
using NAudio.Wave;

namespace WallpaperMotion;

internal sealed class AudioSpectrum : IDisposable
{
    public const int BandCount = 32;
    private const int FftSize = 2048;
    private readonly MMDeviceEnumerator devices = new();
    private readonly NAudio.Dsp.Complex[] fft = new NAudio.Dsp.Complex[FftSize];
    private readonly float[] window = Enumerable.Range(0, FftSize)
        .Select(i => (float)FastFourierTransform.HannWindow(i, FftSize)).ToArray();
    private readonly float[] measured = new float[BandCount];
    private readonly float[] displayed = new float[BandCount];
    public const int WaveformLength = 1024;
    private readonly float[] leftWave = new float[WaveformLength];
    private readonly float[] rightWave = new float[WaveformLength];
    private int waveIndex;
    private int generation;
    private readonly object samples = new();
    private WasapiLoopbackCapture? capture;
    private MMDevice? device;
    private string? deviceId;
    private long nextDeviceCheck;
    private long lastSample;
    private int sampleIndex;
    private float peak = 0.015f;
    public string? Error { get; private set; }
    public int Generation => generation;

    public (string Waveform, float Peak) ReadWaveform()
    {
        Span<byte> bytes = stackalloc byte[WaveformLength * 2];
        float peak = 0;
        lock (samples)
        {
            bool fresh = Environment.TickCount64 - lastSample <= 180;
            for (int i = 0; i < WaveformLength; i++)
            {
                int index = (waveIndex + i) % WaveformLength;
                float left = fresh ? leftWave[index] : 0;
                float right = fresh ? rightWave[index] : 0;
                peak = Math.Max(peak, Math.Max(Math.Abs(left), Math.Abs(right)));
                bytes[i] = Encode(left);
                bytes[i + WaveformLength] = Encode(right);
            }
        }
        return (Convert.ToBase64String(bytes), Math.Min(1, peak));
    }

    private static byte Encode(float value) => (byte)Math.Clamp(MathF.Round(128 + value * 127), 0, 255);

    public float[] Update(bool enabled)
    {
        long now = Environment.TickCount64;
        if (!enabled)
        {
            if (capture != null) StopCapture();
            Array.Clear(displayed);
            return displayed;
        }
        if (now >= nextDeviceCheck)
        {
            nextDeviceCheck = now + 1000;
            CheckDefaultDevice();
        }
        lock (samples)
        {
            if (now - lastSample > 180) Array.Clear(measured);
            peak = Math.Max(0.015f, Math.Max(peak * 0.987f, measured.Max()));
            for (int index = 0; index < BandCount; index++)
            {
                float ratio = Math.Clamp((measured[index] - 0.0006f) / peak, 0, 1);
                float amplitude = MathF.Sqrt(ratio);
                displayed[index] += (amplitude - displayed[index]) * (amplitude > displayed[index] ? 0.65f : 0.19f);
            }
        }
        return displayed;
    }

    private void CheckDefaultDevice()
    {
        try
        {
            var next = devices.GetDefaultAudioEndpoint(DataFlow.Render, Role.Multimedia);
            if (capture != null && next.ID == deviceId)
            {
                next.Dispose();
                return;
            }
            StopCapture();
            device = next;
            deviceId = next.ID;
            capture = new WasapiLoopbackCapture(next);
            capture.DataAvailable += Read;
            capture.RecordingStopped += RecordingStopped;
            capture.StartRecording();
            Error = null;
        }
        catch (Exception error)
        {
            StopCapture();
            Error = "无法读取当前系统声音：" + error.Message;
        }
    }

    private void RecordingStopped(object? sender, StoppedEventArgs args)
    {
        // Reconnect from the main timer and never dispose a device on its capture thread.
        lock (samples)
        {
            if (ReferenceEquals(sender, capture)) deviceId = null;
        }
    }

    private void Read(object? source, WaveInEventArgs args)
    {
        if (source is not WasapiLoopbackCapture active) return;
        var format = active.WaveFormat;
        bool isFloat = format.Encoding == WaveFormatEncoding.IeeeFloat ||
            (format is WaveFormatExtensible extensible && extensible.SubFormat == new Guid("00000003-0000-0010-8000-00aa00389b71"));
        int bytesPerSample = format.BitsPerSample / 8;
        lock (samples)
        {
            if (!ReferenceEquals(capture, active)) return;
            for (int offset = 0; offset + format.BlockAlign <= args.BytesRecorded; offset += format.BlockAlign)
            {
                float mono = 0, left = 0, right = 0;
                for (int channel = 0; channel < format.Channels; channel++)
                {
                    int position = offset + channel * bytesPerSample;
                    float value = bytesPerSample switch
                    {
                        4 when isFloat => BitConverter.ToSingle(args.Buffer, position),
                        4 => BitConverter.ToInt32(args.Buffer, position) / 2147483648f,
                        3 => ((args.Buffer[position] | args.Buffer[position + 1] << 8 | (sbyte)args.Buffer[position + 2] << 16) / 8388608f),
                        2 => BitConverter.ToInt16(args.Buffer, position) / 32768f,
                        _ => 0
                    };
                    if (!float.IsFinite(value)) value = 0;
                    if (channel == 0) left = value;
                    if (channel == 1) right = value;
                    mono += value;
                }
                leftWave[waveIndex] = left;
                rightWave[waveIndex] = format.Channels == 1 ? left : right;
                waveIndex = (waveIndex + 1) % WaveformLength;
                fft[sampleIndex].X = mono / format.Channels * window[sampleIndex];
                fft[sampleIndex].Y = 0;
                if (++sampleIndex != FftSize) continue;
                sampleIndex = 0;
                FastFourierTransform.FFT(true, 11, fft);
                for (int band = 0; band < BandCount; band++)
                {
                    int start = Math.Max(1, (int)(55 * Math.Pow(14000.0 / 55, (double)band / BandCount) * FftSize / format.SampleRate));
                    int end = Math.Min(FftSize / 2, Math.Max(start + 1,
                        (int)(55 * Math.Pow(14000.0 / 55, (double)(band + 1) / BandCount) * FftSize / format.SampleRate)));
                    float power = 0;
                    for (int bin = start; bin < end; bin++)
                        power = Math.Max(power, fft[bin].X * fft[bin].X + fft[bin].Y * fft[bin].Y);
                    measured[band] = MathF.Sqrt(power);
                }
                lastSample = Environment.TickCount64;
            }
        }
    }

    private void StopCapture()
    {
        if (capture != null)
        {
            capture.DataAvailable -= Read;
            capture.RecordingStopped -= RecordingStopped;
            capture.Dispose();
            capture = null;
        }
        device?.Dispose();
        device = null;
        deviceId = null;
        lock (samples)
        {
            Array.Clear(measured);
            Array.Clear(displayed);
            Array.Clear(leftWave);
            Array.Clear(rightWave);
            waveIndex = 0;
            sampleIndex = 0;
            peak = 0.015f;
            lastSample = 0;
            generation++;
        }
    }

    public void Dispose()
    {
        StopCapture();
        devices.Dispose();
    }
}
