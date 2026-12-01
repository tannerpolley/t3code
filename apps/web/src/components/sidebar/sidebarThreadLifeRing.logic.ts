export function sidebarThreadLifeRingColor(fill: number): string {
  const hue = 145 - (fill / 100) * 120;
  return `light-dark(oklch(0.55 0.16 ${hue}), oklch(0.72 0.16 ${hue}))`;
}
