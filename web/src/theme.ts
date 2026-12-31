/** Each palette's name, and the two colours its dot shows. The colours themselves are in styles.css. */
export const themes = {
  light: ['Light', '#0e4a3a', '#dceb4b'], ocean: ['Ocean', '#14607f', '#ffd36b'], sand: ['Sand', '#74502f', '#ffc98a'], slate: ['Slate', '#33333d', '#c8f169'],
  plum: ['Plum', '#5a2a66', '#a9f0cf'], dark: ['Dark', '#081813', '#1d7a61'], midnight: ['Midnight', '#0b0e1d', '#6d6fd0'], ember: ['Ember', '#15100c', '#c98238'],
} as const;
export type Theme = keyof typeof themes;
export const currentTheme = () => document.documentElement.dataset.theme as Theme;
export function setTheme(theme: Theme) {
  document.documentElement.dataset.theme = theme;
  localStorage.setItem('theme', theme);
}
