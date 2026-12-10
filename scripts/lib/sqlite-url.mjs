/** A Prisma/SQLite `file:` URL for an absolute path: forward slashes on every platform (`file:C:/Users/…` on Windows). */
export function sqliteFileUrl(file) {
  return `file:${file.replaceAll("\\", "/")}`;
}
