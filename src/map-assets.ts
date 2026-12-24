export interface MapPngAsset {
  width: number;
  height: number;
  dataUri: string;
}

// Default empty registry so no extracted game binaries are committed to git.
// Run `npm run sync-assets -- <extracted-minimaps-dir>` locally before deploying
// to bundle real Classic World minimap PNGs for curated presets.
export const MAP_PNG_ASSETS: Record<string, MapPngAsset> = {};
