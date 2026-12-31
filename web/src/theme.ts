export const themes = { light: 'Light', dark: 'Dark', plum: 'Plum' } as const;
export type Theme = keyof typeof themes;
export const currentTheme = () => document.documentElement.dataset.theme as Theme;
export function setTheme(theme: Theme) {
  document.documentElement.dataset.theme = theme;
  localStorage.setItem('theme', theme);
}
