import { createTheme, darkTheme } from "@takten/ui";
export const lime = "#d4fa38";
export const theme = createTheme(darkTheme, {
  colors: {
    accent: lime,
    accentHover: "#e5ff75",
    accentPressed: "#afd02d",
    onAccent: "#0e1b23",
    neutral: "#263a50",
    neutralHover: "#3d536e",
    neutralPressed: "#1d314c",
    text: "#f7fcff",
    surface: "#0c1b30",
    border: "#b8e1ff26",
    scrim: "#030b1ab0",
    focus: "#ffffff",
  },
  sounds: {
    press: "swap.wav",
  },
});
