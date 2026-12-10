const saturation = 0.55;
const lightness = 0.42;
const minContrast = 4.5;

function hslToRgb(hue: number, saturation: number, lightness: number): [number, number, number] {
  const chroma = (1 - Math.abs(2 * lightness - 1)) * saturation;
  const slice = (hue % 360) / 60;
  const secondary = chroma * (1 - Math.abs((slice % 2) - 1));
  const [red, green, blue] = slice < 1 ? [chroma, secondary, 0]
    : slice < 2 ? [secondary, chroma, 0]
    : slice < 3 ? [0, chroma, secondary]
    : slice < 4 ? [0, secondary, chroma]
    : slice < 5 ? [secondary, 0, chroma]
    : [chroma, 0, secondary];
  const offset = lightness - chroma / 2;
  return [red + offset, green + offset, blue + offset];
}

function relativeLuminance(red: number, green: number, blue: number) {
  const channel = (value: number) =>
    value <= 0.03928 ? value / 12.92 : Math.pow((value + 0.055) / 1.055, 2.4);
  return 0.2126 * channel(red) + 0.7152 * channel(green) + 0.0722 * channel(blue);
}

export function projectBadgeColors(name: string): { background: string; foreground: string } {
  let hash = 5381;
  for (let index = 0; index < name.length; index++) {
    hash = (hash * 33 + name.charCodeAt(index)) >>> 0;
  }
  const hue = hash % 360;
  const [red, green, blue] = hslToRgb(hue, saturation, lightness);
  const luminance = relativeLuminance(red, green, blue);
  const contrastWhite = (1 + 0.05) / (luminance + 0.05);
  const contrastBlack = (luminance + 0.05) / 0.05;
  const foreground = contrastWhite >= minContrast ? "#ffffff"
    : contrastBlack >= minContrast ? "#000000"
    : contrastWhite >= contrastBlack ? "#ffffff" : "#000000";
  return { background: `hsl(${hue}, ${Math.round(saturation * 100)}%, ${Math.round(lightness * 100)}%)`, foreground };
}
