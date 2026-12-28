/**
 * Reads the archive name from `npm pack --json`. npm 10 prints an array of
 * reports. npm 12 prints an object keyed by package name.
 */
export function packedFilename(output, packageName) {
  const report = JSON.parse(output);
  const packed = Array.isArray(report) ? report[0] : report?.[packageName];
  if (typeof packed?.filename !== "string" || !packed.filename)
    throw new Error(`npm pack did not report a filename for ${packageName}`);
  return packed.filename;
}
