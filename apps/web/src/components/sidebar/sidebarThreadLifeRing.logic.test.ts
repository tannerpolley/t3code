import { expect, it } from "vite-plus/test";
import { sidebarThreadLifeRingColor } from "./sidebarThreadLifeRing.logic";

it.each([
  { fill: 0, color: "green", hue: 145 },
  { fill: 40, color: "yellow", hue: 97 },
  { fill: 75, color: "orange", hue: 55 },
  { fill: 100, color: "red", hue: 25 },
])("uses $color in both themes at $fill% fill", ({ fill, hue }) => {
  expect(sidebarThreadLifeRingColor(fill)).toBe(
    `light-dark(oklch(0.55 0.16 ${hue}), oklch(0.72 0.16 ${hue}))`,
  );
});
