/** @type {import('tailwindcss').Config} */
export default {
  content: ['./index.html', './src/**/*.{vue,ts}'],
  theme: {
    extend: {
      fontFamily: {
        sans: ['Inter', 'system-ui', 'Segoe UI Variable', 'Segoe UI', 'PingFang SC', 'Microsoft YaHei', 'sans-serif']
      },
      transitionDuration: {
        micro: '200ms'
      }
    }
  },
  plugins: []
}