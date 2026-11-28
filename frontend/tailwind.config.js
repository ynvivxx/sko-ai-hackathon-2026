/** @type {import('tailwindcss').Config} */
export default {
  content: [
    "./index.html",
    "./src/**/*.{js,ts,jsx,tsx}",
  ],
  theme: {
    extend: {
      fontFamily: {
        sans: ['Inter', 'Segoe UI', 'system-ui', '-apple-system', 'sans-serif'],
        mono: ['Consolas', 'Monaco', 'monospace'],
      },
      colors: {
        // BoviD design system
        surface: '#F1F5F9',
        panel: '#FFFFFF',
        sidebar: '#F8FAFC',
        border: '#E2E8F0',
        'border-field': '#CBD5E1',
        'text-primary': '#0F172A',
        'text-secondary': '#475569',
        'text-muted': '#64748B',
        primary: '#1D4ED8',
        'primary-bg': '#EFF6FF',
        'ok-text': '#166534',
        'ok-bg': '#DCFCE7',
        'ok-border': '#86EFAC',
        'warn-text': '#92400E',
        'warn-bg': '#FEF3C7',
        'warn-border': '#FCD34D',
        'err-text': '#991B1B',
        'err-bg': '#FEE2E2',
        'err-border': '#FCA5A5',
        'neutral-text': '#334155',
        'neutral-bg': '#F1F5F9',
        'neutral-border': '#CBD5E1',
      },
    },
  },
  plugins: [],
}
