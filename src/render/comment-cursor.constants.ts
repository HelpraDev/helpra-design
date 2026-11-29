export const COMMENT_ICON_PATH = 'M21 11a9 9 0 0 1-9 9H3l2-5a9 9 0 1 1 16-4ZM8 9h8M8 13h5';

// Rasterized toolbar icon for the canvas and the isolated preview.
const bubblePng =
  'iVBORw0KGgoAAAANSUhEUgAAABgAAAAYCAYAAADgdz34AAADLklEQVR4nLRVSU9TURT+7qMMUloHCIOBhbQgEFEQIhvQBCIJ' +
  'k0piNAwmyBTjQiHEyBC3BqLRP6BuCBI0IRo2xg1UMOAAiQEsPGpoERQKLQaB0kLf9b7GNm2hhWr4Nvfd7573nXuGd54EXqBQ' +
  'KGL8/WgdAVfNtvLtFnQAArmj1miGPGmQncikJATQTcU9CjQRQvzOZGQgK+ssIqOiIJPJwU9OgOd5qFR9wu+VFY45ajdZrLe0' +
  'Wu2vXR1ERERID8tDVEw4LS+/APUNDYiOjtnpHjAYDGhpasQ7VZ8Yjc4KUzrP/1hytvFze4eLORrZzcTP3W9tw+26esjlB+EJ' +
  'wcHBKCy6AJlcjoH+/kMcJGlLhuV2jw6OK5VlHEfuVtXUorKqGnvFqZQU6PV6fB0fjw0LPWJZMhj77WfOKSKJcYrJA1Kp8v3g' +
  'BxIUFARfYDabcbn4ItVovlkmpjQhjNoSec5uEB9/LBOExJWWlfssLiIwMBA1tTdYdhGYoFRm2nmHAz/K5YprdnYO/hWn09P+' +
  'qgq5dk7iOCVIFpcTyckO6tnTJ+jr7YU3ZOfkoOJ6pe1Z7Lbw8AjoFxfOs22zSwSs58NYVwj+/v6Ol/ULC9gN7jYKpVIUO7kt' +
  'AlbtufX1dW5tbRVSaYiNa2xuga9YNhrFy67Y944IGDsqLlP8FP4HOp2WMq1x+94RgZVgTPwoenpeIyU11cZ5qoFz3p0xMzMD' +
  'k8lEQIRhuEewump6SylmX3Z12QxFeKqBJ358bMy2UgEjds5lFiXExRYSwvXkFxTi4aPH8AWU3e5aaQkdGRkmVmwl8rx2wiUC' +
  'mzeLdZh9KVtm8wZ8RefzDojirABv7OIiJC5WAZJqdhPJlasl8AViSh+0tbIYYDBvChXOZ84RsP8KuRkaFkYzs7KwV3R2dOBS' +
  'UYHAZhGBYK2cnp52KZAjgsT42DzWXpFlZeUQB4o3LC0uYmhoEC9YQ3z+9FHse6MAWsNrpnvcbR1KbJJ2M+XihIREhMhkHsVn' +
  'v89Y5+fnncY8fUXXNqon5uYMO9k71YDoWBJVarUa3kAInacgX1g6hsmmMKrW6X56tcc+g8M+Y98d/AEAAP//l5I/HQAAAAZJ' +
  'REFUAwBunDGbOBLntAAAAABJRU5ErkJggg==';

const COMMENT_CURSOR_IMAGE = `data:image/png;base64,${bubblePng}`;

// The tip of the speech bubble is the point placed on the canvas.
const COMMENT_CURSOR_HOTSPOT = { x: 3, y: 20 } as const;
export const COMMENT_CURSOR = `url("${COMMENT_CURSOR_IMAGE}") ${COMMENT_CURSOR_HOTSPOT.x} ${COMMENT_CURSOR_HOTSPOT.y}, default`;
