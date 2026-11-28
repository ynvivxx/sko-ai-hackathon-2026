/** @type {import('tailwindcss').Config} */
export default {
  content: ['./index.html', './src/**/*.{js,ts,jsx,tsx}'],
  theme: {
    extend: {
      colors: {
        surface: '#f4f6f1',
        panel: '#ffffff',
        sidebar: '#fbfcf8',
        border: '#e0e6dc',
        'border-field': '#cbd6c9',
        'text-primary': '#202c24',
        'text-secondary': '#485b4d',
        'text-muted': '#5c6b60',
        primary: '#2a583e',
        'primary-bg': '#edf4e9',
        'ok-text': '#28543c',
        'ok-bg': '#e7f3e6',
        'ok-border': '#c8dec9',
        'warn-text': '#76520b',
        'warn-bg': '#fff4da',
        'warn-border': '#efdaaa',
        'err-text': '#972f28',
        'err-bg': '#fff1ee',
        'err-border': '#f0c9c3',
        'neutral-text': '#45564b',
        'neutral-bg': '#edf1eb',
        'neutral-border': '#dbe3d9',
      },
    },
  },
  plugins: [],
}
