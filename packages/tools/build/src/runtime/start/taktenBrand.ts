/**
 * Canonical Takten engine brand marks for splash screens, browser favicons, and desktop app icons.
 * Matches `packages/tools/desktop/assets/takten.svg` and the desktop launcher 3-beat T geometry.
 * Browser-portable: zero Node, Bun, or Effect imports.
 */

const SQUIRCLE_PATH =
  "M398 100h228c147 0 205.8 14.4 244.7 53.3S924 251 924 398v228c0 147-14.4 205.8-53.3 244.7S773 924 626 924H398c-147 0-205.8-14.4-244.7-53.3S100 773 100 626V398c0-147 14.4-205.8 53.3-244.7S251 100 398 100Z";

/**
 * Full-fidelity 1024x1024 Takten app tile SVG (matches `packages/tools/desktop/assets/takten.svg`).
 * Used to rasterize native desktop `.icns` app icons when a game does not specify a custom icon.
 */
export const TAKTEN_APP_ICON_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1024 1024" width="1024" height="1024" fill="none">
  <defs>
    <filter id="a-shadow" filterUnits="userSpaceOnUse" x="0" y="0" width="1024" height="1024">
      <feDropShadow dx="0" dy="22" stdDeviation="24" flood-color="#04070B" flood-opacity="0.46"/>
      <feDropShadow dx="0" dy="6" stdDeviation="7" flood-color="#04070B" flood-opacity="0.32"/>
    </filter>
    <filter id="a-emblem-shadow" filterUnits="userSpaceOnUse" x="200" y="210" width="624" height="620">
      <feDropShadow dx="0" dy="14" stdDeviation="16" flood-color="#03080E" flood-opacity="0.50"/>
    </filter>
    <linearGradient id="a-bg" x1="120" y1="100" x2="904" y2="924" gradientUnits="userSpaceOnUse">
      <stop offset="0%" stop-color="#0C1118"/>
      <stop offset="35%" stop-color="#111822"/>
      <stop offset="70%" stop-color="#172230"/>
      <stop offset="100%" stop-color="#1D2B3B"/>
    </linearGradient>
    <radialGradient id="a-glow" cx="512" cy="350" r="430" gradientUnits="userSpaceOnUse">
      <stop offset="0%" stop-color="#22B8CF" stop-opacity="0.18"/>
      <stop offset="48%" stop-color="#0E8B9F" stop-opacity="0.06"/>
      <stop offset="100%" stop-color="#0C8599" stop-opacity="0"/>
    </radialGradient>
    <linearGradient id="a-rim" x1="512" y1="100" x2="512" y2="924" gradientUnits="userSpaceOnUse">
      <stop offset="0%" stop-color="#FFFFFF" stop-opacity="0.24"/>
      <stop offset="28%" stop-color="#B9EFF7" stop-opacity="0.08"/>
      <stop offset="100%" stop-color="#000000" stop-opacity="0.30"/>
    </linearGradient>
    <linearGradient id="a-beat-left" x1="264" y1="272" x2="408" y2="390" gradientUnits="userSpaceOnUse">
      <stop offset="0%" stop-color="#7AE5F2"/>
      <stop offset="100%" stop-color="#1CA2B8"/>
    </linearGradient>
    <linearGradient id="a-beat-top" x1="446" y1="272" x2="760" y2="394" gradientUnits="userSpaceOnUse">
      <stop offset="0%" stop-color="#F5FEFF"/>
      <stop offset="45%" stop-color="#9BEBF5"/>
      <stop offset="100%" stop-color="#25BDD4"/>
    </linearGradient>
    <linearGradient id="a-stem" x1="512" y1="428" x2="512" y2="746" gradientUnits="userSpaceOnUse">
      <stop offset="0%" stop-color="#7AE5F2"/>
      <stop offset="45%" stop-color="#28BFD6"/>
      <stop offset="100%" stop-color="#0F899E"/>
    </linearGradient>
    <linearGradient id="a-top-specular" x1="512" y1="272" x2="512" y2="386" gradientUnits="userSpaceOnUse">
      <stop offset="0%" stop-color="#FFFFFF" stop-opacity="0.78"/>
      <stop offset="38%" stop-color="#FFFFFF" stop-opacity="0"/>
    </linearGradient>
    <path id="a-squircle" d="${SQUIRCLE_PATH}"/>
  </defs>
  <g filter="url(#a-shadow)"><use href="#a-squircle" fill="url(#a-bg)"/></g>
  <use href="#a-squircle" fill="url(#a-glow)"/>
  <path d="M399.5 101.5h225c145 0 205.3 13.5 244.9 53.1s53.1 99.9 53.1 244.9v225c0 145-13.5 205.3-53.1 244.9s-99.9 53.1-244.9 53.1h-225c-145 0-205.3-13.5-244.9-53.1s-53.1-99.9-53.1-244.9v-225c0-145 13.5-205.3 53.1-244.9s99.9-53.1 244.9-53.1Z" stroke="url(#a-rim)" stroke-width="2.5"/>
  <g filter="url(#a-emblem-shadow)">
    <rect x="264" y="272" width="142" height="114" rx="28" fill="url(#a-beat-left)"/>
    <rect x="265.25" y="273.25" width="139.5" height="111.5" rx="26.75" stroke="#FFFFFF" stroke-opacity="0.28" stroke-width="2.5"/>
    <rect x="446" y="272" width="314" height="114" rx="28" fill="url(#a-beat-top)"/>
    <rect x="447.25" y="273.25" width="311.5" height="111.5" rx="26.75" stroke="url(#a-top-specular)" stroke-width="2.5"/>
    <rect x="446" y="428" width="132" height="318" rx="28" fill="url(#a-stem)"/>
    <rect x="447.25" y="429.25" width="129.5" height="315.5" rx="26.75" stroke="#B6F3FB" stroke-opacity="0.34" stroke-width="2.5"/>
  </g>
</svg>`;

/**
 * Inline splash emblem SVG rendered on the default web start screen when no custom `startScreen.logo`
 * is provided. Uses lightweight CSS drop-shadow + per-beat pulse classes (`tk-b1` / `tk-b2` / `tk-b3`).
 */
export const TAKTEN_SPLASH_EMBLEM_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="88 88 848 848" fill="none" aria-hidden="true">
  <defs>
    <linearGradient id="tk-bg" x1="120" y1="100" x2="904" y2="924" gradientUnits="userSpaceOnUse">
      <stop offset="0%" stop-color="#0C1118"/>
      <stop offset="55%" stop-color="#141F2D"/>
      <stop offset="100%" stop-color="#1D2B3B"/>
    </linearGradient>
    <radialGradient id="tk-glow" cx="512" cy="340" r="420" gradientUnits="userSpaceOnUse">
      <stop offset="0%" stop-color="#22B8CF" stop-opacity="0.2"/>
      <stop offset="52%" stop-color="#0E8B9F" stop-opacity="0.06"/>
      <stop offset="100%" stop-color="#0C8599" stop-opacity="0"/>
    </radialGradient>
    <linearGradient id="tk-rim" x1="512" y1="100" x2="512" y2="924" gradientUnits="userSpaceOnUse">
      <stop offset="0%" stop-color="#FFFFFF" stop-opacity="0.26"/>
      <stop offset="30%" stop-color="#B9EFF7" stop-opacity="0.08"/>
      <stop offset="100%" stop-color="#000000" stop-opacity="0.32"/>
    </linearGradient>
    <linearGradient id="tk-bl" x1="264" y1="272" x2="408" y2="390" gradientUnits="userSpaceOnUse">
      <stop offset="0%" stop-color="#7AE5F2"/>
      <stop offset="100%" stop-color="#1CA2B8"/>
    </linearGradient>
    <linearGradient id="tk-bt" x1="446" y1="272" x2="760" y2="394" gradientUnits="userSpaceOnUse">
      <stop offset="0%" stop-color="#F5FEFF"/>
      <stop offset="45%" stop-color="#9BEBF5"/>
      <stop offset="100%" stop-color="#25BDD4"/>
    </linearGradient>
    <linearGradient id="tk-st" x1="512" y1="428" x2="512" y2="746" gradientUnits="userSpaceOnUse">
      <stop offset="0%" stop-color="#7AE5F2"/>
      <stop offset="45%" stop-color="#28BFD6"/>
      <stop offset="100%" stop-color="#0F899E"/>
    </linearGradient>
  </defs>
  <path d="${SQUIRCLE_PATH}" fill="url(#tk-bg)"/>
  <path d="${SQUIRCLE_PATH}" fill="url(#tk-glow)"/>
  <path d="${SQUIRCLE_PATH}" stroke="url(#tk-rim)" stroke-width="5"/>
  <rect class="tk-b1" x="264" y="272" width="142" height="114" rx="28" fill="url(#tk-bl)"/>
  <rect class="tk-b2" x="446" y="272" width="314" height="114" rx="28" fill="url(#tk-bt)"/>
  <rect class="tk-b3" x="446" y="428" width="132" height="318" rx="28" fill="url(#tk-st)"/>
</svg>`;

/**
 * Monochrome 20x20 Takten 3-beat T mark (`fill="currentColor"`), matching the desktop launcher chrome.
 * Used in the subtle bottom engine badge on the default web start screen.
 */
export const TAKTEN_MARK_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 20 20" fill="none" aria-hidden="true"><rect x="2" y="3" width="4.75" height="3.75" rx="1.1" fill="currentColor" opacity="0.72"/><rect x="8.25" y="3" width="9.75" height="3.75" rx="1.1" fill="currentColor"/><rect x="8.25" y="8.25" width="3.85" height="9.25" rx="1.1" fill="currentColor"/></svg>`;

/** Compact, crisp favicon SVG without drop-shadow filters so 16x16 and 32x32 tabs stay sharp. */
const TAKTEN_FAVICON_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64" fill="none"><defs><linearGradient id="g" x1="6" y1="4" x2="58" y2="60" gradientUnits="userSpaceOnUse"><stop stop-color="#0C1118"/><stop offset="1" stop-color="#1D2B3B"/></linearGradient><linearGradient id="t" x1="28" y1="14" x2="50" y2="24" gradientUnits="userSpaceOnUse"><stop stop-color="#F5FEFF"/><stop offset="1" stop-color="#25BDD4"/></linearGradient><linearGradient id="s" x1="32" y1="26" x2="32" y2="50" gradientUnits="userSpaceOnUse"><stop stop-color="#7AE5F2"/><stop offset="1" stop-color="#0F899E"/></linearGradient></defs><rect x="2" y="2" width="60" height="60" rx="15" fill="url(#g)" stroke="#FFFFFF" stroke-opacity="0.16" stroke-width="1.5"/><rect x="14" y="15" width="10.5" height="8.5" rx="2.4" fill="#46C7DA"/><rect x="27.5" y="15" width="22.5" height="8.5" rx="2.4" fill="url(#t)"/><rect x="27.5" y="26.5" width="9.5" height="23" rx="2.4" fill="url(#s)"/></svg>`;

/** Default browser favicon data URI (`<link rel="icon">`). */
export const TAKTEN_FAVICON_DATA_URI = `data:image/svg+xml,${encodeURIComponent(TAKTEN_FAVICON_SVG)}`;
