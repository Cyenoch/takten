import { createTheme, darkTheme } from "@takten/ui";

export const lime = "#d4fa38";
export const ember = "#ff5d38";
export const vermilion = "#e8442a";
export const championGold = "#f6c644";
export const obsidian = "#080c12";

export const theme = createTheme(darkTheme, {
  colors: {
    background: "#070b10",
    accent: ember,
    accentHover: "#ff724f",
    accentPressed: "#c93822",
    onAccent: "#ffffff",
    neutral: "#121821",
    neutralHover: "#1d2736",
    neutralPressed: "#0b1017",
    text: "#f4f7fb",
    textMuted: "#9db0c4",
    surface: obsidian,
    sunken: "#05080c",
    border: "#ffffff1e",
    borderStrong: "#ffffff3c",
    scrim: "#05080cd4",
    focus: "#ffffff",
  },
  sounds: {
    press: "swap.wav",
  },
});
