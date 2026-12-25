// Background ambient color system for boundlss.
// Pure helpers keep color math deterministic and reusable in UI, events and tests.

export const DEFAULT_BG_COLOR = '#FB923C';
export const DEFAULT_BG_INTENSITY = 50;
export const DEFAULT_BG_DIALOG_TINT = 100;
export const DEFAULT_BG_BUBBLE_TINT = 100;

export const BG_PRESETS = Object.freeze([
  { id: 'plain', name: '素白', color: '' },
  { id: 'aurora', name: '极光蓝', color: '#3B82F6' },
  { id: 'sea', name: '海盐', color: '#0EA5E9' },
  { id: 'mint', name: '薄荷青', color: '#14B8A6' },
  { id: 'sprout', name: '嫩芽', color: '#84CC16' },
  { id: 'lemon', name: '柠光', color: '#EAB308' },
  { id: 'peach', name: '蜜桃', color: '#FB923C' },
  { id: 'sakura', name: '樱粉', color: '#EC4899' },
  { id: 'iris', name: '紫藤', color: '#8B5CF6' },
  { id: 'mist', name: '雾松', color: '#64748B' },
]);

function clamp(n, min, max) {
  return Math.min(max, Math.max(min, n));
}

export function normalizeBgColor(value) {
  let raw = String(value ?? '').trim();
  if (!raw) return '';
  if (raw[0] === '#') raw = raw.slice(1);
  if (/^[0-9a-fA-F]{3}$/.test(raw)) {
    raw = raw
      .split('')
      .map((c) => c + c)
      .join('');
  }
  if (!/^[0-9a-fA-F]{6}$/.test(raw)) return '';
  const hex = `#${raw.toUpperCase()}`;
  return hex === '#FFFFFF' ? '' : hex;
}

export function clampBgIntensity(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return DEFAULT_BG_INTENSITY;
  return Math.round(clamp(n, 6, 100));
}

export function clampBgDialogTint(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return DEFAULT_BG_DIALOG_TINT;
  return Math.round(clamp(n, 0, 100));
}

export function clampBgBubbleTint(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return DEFAULT_BG_BUBBLE_TINT;
  return Math.round(clamp(n, 0, 100));
}

export function hexToRgb(value) {
  const hex = normalizeBgColor(value);
  if (!hex) return { r: 255, g: 255, b: 255 };
  return {
    r: parseInt(hex.slice(1, 3), 16),
    g: parseInt(hex.slice(3, 5), 16),
    b: parseInt(hex.slice(5, 7), 16),
  };
}

export function rgbToHex({ r, g, b }) {
  const part = (n) => clamp(Math.round(n), 0, 255).toString(16).padStart(2, '0').toUpperCase();
  return `#${part(r)}${part(g)}${part(b)}`;
}

export function rgbToHsl({ r, g, b }) {
  const rn = r / 255;
  const gn = g / 255;
  const bn = b / 255;
  const max = Math.max(rn, gn, bn);
  const min = Math.min(rn, gn, bn);
  const l = (max + min) / 2;
  if (max === min) return { h: 0, s: 0, l };
  const d = max - min;
  const s = d / (1 - Math.abs(2 * l - 1));
  let h;
  if (max === rn) h = ((gn - bn) / d) % 6;
  else if (max === gn) h = (bn - rn) / d + 2;
  else h = (rn - gn) / d + 4;
  h *= 60;
  if (h < 0) h += 360;
  return { h, s, l };
}

export function hslToRgb(h, s, l) {
  const hh = ((h % 360) + 360) % 360;
  const ss = clamp(s, 0, 1);
  const ll = clamp(l, 0, 1);
  const c = (1 - Math.abs(2 * ll - 1)) * ss;
  const x = c * (1 - Math.abs(((hh / 60) % 2) - 1));
  const m = ll - c / 2;
  let r = 0;
  let g = 0;
  let b = 0;
  if (hh < 60) [r, g, b] = [c, x, 0];
  else if (hh < 120) [r, g, b] = [x, c, 0];
  else if (hh < 180) [r, g, b] = [0, c, x];
  else if (hh < 240) [r, g, b] = [0, x, c];
  else if (hh < 300) [r, g, b] = [x, 0, c];
  else [r, g, b] = [c, 0, x];
  return {
    r: Math.round((r + m) * 255),
    g: Math.round((g + m) * 255),
    b: Math.round((b + m) * 255),
  };
}

export function rgbToHsv({ r, g, b }) {
  const rn = r / 255;
  const gn = g / 255;
  const bn = b / 255;
  const max = Math.max(rn, gn, bn);
  const min = Math.min(rn, gn, bn);
  const d = max - min;
  let h = 0;
  if (d !== 0) {
    if (max === rn) h = ((gn - bn) / d) % 6;
    else if (max === gn) h = (bn - rn) / d + 2;
    else h = (rn - gn) / d + 4;
    h *= 60;
    if (h < 0) h += 360;
  }
  return { h, s: max === 0 ? 0 : d / max, v: max };
}

export function hexToHsv(value) {
  return rgbToHsv(hexToRgb(value));
}

export function hsvToHex(h, s, v = 1) {
  const hh = ((h % 360) + 360) % 360;
  const ss = clamp(s, 0, 1);
  const vv = clamp(v, 0, 1);
  const c = vv * ss;
  const x = c * (1 - Math.abs(((hh / 60) % 2) - 1));
  const m = vv - c;
  let r = 0;
  let g = 0;
  let b = 0;
  if (hh < 60) [r, g, b] = [c, x, 0];
  else if (hh < 120) [r, g, b] = [x, c, 0];
  else if (hh < 180) [r, g, b] = [0, c, x];
  else if (hh < 240) [r, g, b] = [0, x, c];
  else if (hh < 300) [r, g, b] = [x, 0, c];
  else [r, g, b] = [c, 0, x];
  const hex = rgbToHex({ r: (r + m) * 255, g: (g + m) * 255, b: (b + m) * 255 });
  return hex === '#FFFFFF' ? '' : hex;
}

export function bgWheelPoint(value) {
  const color = normalizeBgColor(value);
  const hsv = hexToHsv(color || '#FFFFFF');
  const sat = color ? clamp(hsv.s, 0, 1) : 0;
  const rad = (hsv.h * Math.PI) / 180;
  return {
    left: 50 + Math.sin(rad) * sat * 50,
    top: 50 - Math.cos(rad) * sat * 50,
    h: hsv.h,
    s: sat,
  };
}

export function findBgPreset(value) {
  const target = normalizeBgColor(value);
  return BG_PRESETS.find((p) => normalizeBgColor(p.color) === target) || null;
}

function rgba({ r, g, b }, alpha) {
  return `rgba(${r}, ${g}, ${b}, ${Number(alpha).toFixed(3)})`;
}

function contrastOnWhite({ r, g, b }) {
  const lin = (v) => {
    const c = v / 255;
    return c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
  };
  const lum = 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
  return 1.05 / (lum + 0.05);
}

function readableAccent(h, s, startL) {
  let l = startL;
  let rgb = hslToRgb(h, s, l);
  let guard = 0;
  while (contrastOnWhite(rgb) < 4.5 && l > 0.22 && guard < 40) {
    l -= 0.015;
    rgb = hslToRgb(h, s, l);
    guard += 1;
  }
  return { rgb, l };
}

function plainTheme(color, intensity) {
  return {
    active: false,
    color: color || '',
    intensity,
    canvasBg: '#FFFFFF',
    sidebarBg: '#F9F9F9',
    canvasBgImage: 'none',
    chatTopBg: 'rgba(255, 255, 255, 0.9)',
    composerDockBg: 'linear-gradient(180deg, rgba(255, 255, 255, 0), #FFFFFF 24%)',
    composerShadowTint: 'rgba(16, 24, 40, 0.05)',
    composerBg: '#FFFFFF',
    composerBorder: '#E4E7EC',
    composerFocusBorder: '#A9C1FF',
    composerFocusRing: 'rgba(37, 99, 235, 0.08)',
    bubbleBg: '#EEF3FF',
    bubbleBorder: '#DDE7FF',
    bubbleText: '#132760',
    glowA: 'rgba(255, 255, 255, 0)',
    glowB: 'rgba(255, 255, 255, 0)',
  };
}

export function computeBackgroundTheme(raw) {
  const color = normalizeBgColor(raw?.bgColor);
  const intensity = clampBgIntensity(raw?.bgIntensity);
  const dialogTint = clampBgDialogTint(raw?.bgDialogTint);
  const bubbleTint = clampBgBubbleTint(raw?.bgBubbleTint);
  if (!color) return plainTheme(color, intensity);
  const picked = hexToRgb(color);
  const hsl = rgbToHsl(picked);
  if (hsl.s < 0.04) return plainTheme(color, intensity);

  const h = hsl.h;
  const t = intensity / 100;
  const satWash = clamp(hsl.s * 0.95, 0.1, 0.86);
  const canvasRgb = hslToRgb(h, satWash * 0.72, (97.6 - 3.7 * t) / 100);
  const sidebarRgb = hslToRgb(h, satWash * 0.5, (97.8 - 1.9 * t) / 100);
  const topRgb = hslToRgb(h, satWash * 0.42, (98.4 - 1.2 * t) / 100);
  const glowRgbA = hslToRgb(h, Math.min(0.92, satWash * 1.06), 0.64);
  const glowRgbB = hslToRgb((h + 34) % 360, Math.min(0.9, satWash), 0.69);

  const alphaA = 0.05 + 0.24 * t;
  const alphaB = 0.035 + 0.16 * t;
  const glowStopA = rgba(glowRgbA, alphaA);
  const glowEndA = rgba(glowRgbA, 0);
  const glowStopB = rgba(glowRgbB, alphaB);
  const glowEndB = rgba(glowRgbB, 0);
  const canvasBg = rgbToHex(canvasRgb);
  const canvasBgImage = `radial-gradient(ellipse 72% 60% at 12% -2%, ${glowStopA} 0%, ${glowEndA} 70%), radial-gradient(ellipse 64% 58% at 98% 102%, ${glowStopB} 0%, ${glowEndB} 72%)`;
  const composerDockBg = `linear-gradient(180deg, ${rgba(canvasRgb, 0)} 0%, ${rgba(canvasRgb, 0.86)} 30%, ${rgba(canvasRgb, 1)} 100%)`;

  // Dialog (composer) tint follows the wheel hue with its own strength: 0 = pure white.
  let composerBg = '#FFFFFF';
  let composerBorder = '#E4E7EC';
  let composerFocusBorder = '#A9C1FF';
  let composerFocusRing = 'rgba(37, 99, 235, 0.08)';
  if (dialogTint > 0) {
    const dt = dialogTint / 100;
    const composerL = (97.2 - 7.6 * dt) / 100;
    const composerS = clamp(hsl.s * 0.86 * (0.22 + 0.78 * dt), 0.06, 0.72);
    const composerRgb = hslToRgb(h, composerS, composerL);
    const edgeRgb = hslToRgb(h, clamp(satWash * 0.9, 0.18, 0.78), 0.72);
    composerBg = rgbToHex(composerRgb);
    composerBorder = rgba(edgeRgb, 0.12 + 0.26 * dt);
    composerFocusBorder = rgba(edgeRgb, 0.46 + 0.24 * dt);
    composerFocusRing = rgba(glowRgbA, 0.10 + 0.12 * dt);
  }

  // User message bubble tint follows the wheel hue with its own strength: 0 = pure white.
  let bubbleBg = '#FFFFFF';
  let bubbleBorder = rgba(hslToRgb(h, clamp(satWash * 0.9, 0.18, 0.78), 0.72), 0.12);
  let bubbleText = rgbToHex(hslToRgb(h, clamp(hsl.s * 0.56, 0.12, 0.56), 0.24));
  if (bubbleTint > 0) {
    const bt = bubbleTint / 100;
    const bubbleL = (96.8 - 6.2 * bt) / 100;
    const bubbleS = clamp(hsl.s * 0.9 * (0.2 + 0.8 * bt), 0.05, 0.85);
    const bubbleRgb = hslToRgb(h, bubbleS, bubbleL);
    const edgeRgb = hslToRgb(h, clamp(satWash * 0.9, 0.18, 0.78), 0.7);
    bubbleBg = rgbToHex(bubbleRgb);
    bubbleBorder = rgba(edgeRgb, 0.14 + 0.2 * bt);
  }

  // Accent family: blue text, borders, filled buttons and opened menus all follow the wheel hue.
  const accentS = clamp(hsl.s, 0.45, 0.9);
  const accentPick = readableAccent(h, accentS, 0.46);
  const accentRgb = accentPick.rgb;
  const accent = rgbToHex(accentRgb);
  const accentStrong = rgbToHex(readableAccent(h, accentS, Math.min(0.38, accentPick.l - 0.06)).rgb);
  const accentSoft = rgbToHex(hslToRgb(h, clamp(accentS * 0.72, 0.32, 0.82), 0.955));
  const accentSoft2 = rgbToHex(hslToRgb(h, clamp(accentS * 0.78, 0.36, 0.86), 0.918));
  const accentBorder = rgbToHex(hslToRgb(h, clamp(accentS * 0.62, 0.28, 0.72), 0.82));
  const accentBorderStrong = rgbToHex(hslToRgb(h, clamp(accentS * 0.72, 0.32, 0.8), 0.8));
  const accentGhost = rgbToHex(hslToRgb(h, clamp(accentS * 0.5, 0.14, 0.55), 0.975));
  const selected = rgbToHex(hslToRgb(h, clamp(accentS * 0.66, 0.3, 0.78), 0.935));
  const menuBg = rgbToHex(hslToRgb(h, clamp(accentS * 0.36, 0.1, 0.36), 0.988));
  const menuSoft = rgbToHex(hslToRgb(h, clamp(accentS * 0.42, 0.12, 0.42), 0.962));
  const menuBorder = rgba(hslToRgb(h, clamp(accentS * 0.55, 0.22, 0.6), 0.78), 0.24);
  const accentRing = rgba(accentRgb, 0.14);

  // Neutral surfaces and typography pick up a restrained version of the wheel hue,
  // so cards, code blocks, borders and secondary copy stay in the same color family.
  const neutralS = (scale, min, max) => clamp(satWash * scale, min, max);
  const cardBg = rgbToHex(hslToRgb(h, neutralS(0.2, 0.05, 0.14), 0.996));
  const softBg = rgbToHex(hslToRgb(h, neutralS(0.34, 0.07, 0.3), 0.962));
  const soft2Bg = rgbToHex(hslToRgb(h, neutralS(0.4, 0.09, 0.36), 0.918));
  const border = rgbToHex(hslToRgb(h, neutralS(0.24, 0.07, 0.24), 0.888));
  const borderSoft = rgbToHex(hslToRgb(h, neutralS(0.22, 0.06, 0.2), 0.924));
  const borderStrong = rgbToHex(hslToRgb(h, neutralS(0.28, 0.08, 0.26), 0.8));
  const text = rgbToHex(hslToRgb(h, neutralS(0.22, 0.04, 0.2), 0.1));
  const text2 = rgbToHex(hslToRgb(h, neutralS(0.22, 0.04, 0.22), 0.235));
  const muted = rgbToHex(hslToRgb(h, neutralS(0.2, 0.04, 0.2), 0.435));
  const muted2 = rgbToHex(hslToRgb(h, neutralS(0.18, 0.04, 0.18), 0.6));
  const codeBg = rgbToHex(hslToRgb(h, neutralS(0.26, 0.06, 0.22), 0.953));
  const codeHead = rgbToHex(hslToRgb(h, neutralS(0.28, 0.06, 0.24), 0.92));
  const shadowRgb = hslToRgb(h, neutralS(0.26, 0.06, 0.22), 0.11);
  const overlay = rgba(shadowRgb, 0.44);
  const toastBg = rgbToHex(hslToRgb(h, neutralS(0.26, 0.06, 0.24), 0.12));
  const shadow = `0 1px 2px ${rgba(shadowRgb, 0.05)}, 0 1px 3px ${rgba(shadowRgb, 0.04)}`;
  const shadowMd = `0 8px 24px ${rgba(shadowRgb, 0.1)}`;
  const shadowLg = `0 20px 48px ${rgba(shadowRgb, 0.17)}`;

  return {
    active: true,
    color,
    intensity,
    dialogTint,
    bubbleTint,
    cardBg,
    softBg,
    soft2Bg,
    border,
    borderSoft,
    borderStrong,
    text,
    text2,
    muted,
    muted2,
    codeBg,
    codeHead,
    toastBg,
    overlay,
    shadow,
    shadowMd,
    shadowLg,
    accent,
    accentStrong,
    accentSoft,
    accentSoft2,
    accentBorder,
    accentBorderStrong,
    accentGhost,
    accentRgb: `${accentRgb.r}, ${accentRgb.g}, ${accentRgb.b}`,
    accentRing,
    selected,
    menuBg,
    menuSoft,
    menuBorder,
    canvasBg,
    sidebarBg: rgbToHex(sidebarRgb),
    canvasBgImage,
    chatTopBg: rgba(topRgb, 0.88),
    composerDockBg,
    composerShadowTint: rgba(glowRgbA, 0.06 + 0.14 * t),
    composerBg,
    composerBorder,
    composerFocusBorder,
    composerFocusRing,
    bubbleBg,
    bubbleBorder,
    bubbleText,
    glowA: glowStopA,
    glowB: glowStopB,
  };
}

export function applyBackgroundTheme(raw, doc) {
  const targetDoc = doc || (typeof document !== 'undefined' ? document : null);
  const theme = computeBackgroundTheme(raw);
  const root = targetDoc?.documentElement;
  if (!root) return theme;
  root.classList.toggle('bg-themed', !!theme.active);
  const vars = {
    '--card': theme.cardBg,
    '--soft': theme.softBg,
    '--soft-2': theme.soft2Bg,
    '--border': theme.border,
    '--border-soft': theme.borderSoft,
    '--border-strong': theme.borderStrong,
    '--text': theme.text,
    '--text-2': theme.text2,
    '--muted': theme.muted,
    '--muted-2': theme.muted2,
    '--code-bg': theme.codeBg,
    '--code-head': theme.codeHead,
    '--toast-bg': theme.toastBg,
    '--overlay': theme.overlay,
    '--shadow': theme.shadow,
    '--shadow-md': theme.shadowMd,
    '--shadow-lg': theme.shadowLg,
    '--accent': theme.accent,
    '--accent-strong': theme.accentStrong,
    '--accent-soft': theme.accentSoft,
    '--accent-soft-2': theme.accentSoft2,
    '--accent-border': theme.accentBorder,
    '--accent-border-strong': theme.accentBorderStrong,
    '--accent-ghost': theme.accentGhost,
    '--accent-rgb': theme.accentRgb,
    '--accent-ring': theme.accentRing,
    '--selected': theme.selected,
    '--selection-bg': theme.selected,
    '--menu-bg': theme.menuBg,
    '--menu-soft': theme.menuSoft,
    '--menu-border': theme.menuBorder,
    '--canvas-bg': theme.canvasBg,
    '--sidebar-bg': theme.sidebarBg,
    '--canvas-bg-image': theme.canvasBgImage,
    '--chat-top-bg': theme.chatTopBg,
    '--composer-dock-bg': theme.composerDockBg,
    '--composer-shadow-tint': theme.composerShadowTint,
    '--composer-bg': theme.composerBg,
    '--composer-border': theme.composerBorder,
    '--composer-focus-border': theme.composerFocusBorder,
    '--composer-focus-ring': theme.composerFocusRing,
    '--bubble-bg': theme.bubbleBg,
    '--bubble-border': theme.bubbleBorder,
    '--bubble-text': theme.bubbleText,
  };
  for (const [key, value] of Object.entries(vars)) {
    if (theme.active) root.style.setProperty(key, value);
    else root.style.removeProperty(key);
  }
  return theme;
}