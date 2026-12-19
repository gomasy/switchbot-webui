const { Namer } = require("@parcel/plugin");
const path = require("node:path");

// Keep the icon PNGs under stable names, as Parcel does for the manifest: an
// installed PWA re-fetches them after a deploy. Everything else stays hashed.
// CommonJS because Parcel warns on every build for an .mjs plugin.
module.exports = new Namer({
  name({ bundle }) {
    const asset = bundle.getMainEntry();
    // null defers to the default namer, which appends the content hash.
    if (!asset || !isInstalledIcon(asset.filePath)) {
      return null;
    }
    return path.basename(asset.filePath);
  },
});

// The manifest icons and favicons.
function isInstalledIcon(filePath) {
  const { dir, ext } = path.parse(filePath);
  return path.basename(dir) === "icons" && ext === ".png";
}
