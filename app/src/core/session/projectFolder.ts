/** The project folder Claude uses for the real path of a working directory. */
export function projectFolderOf(realCwd: string): string {
  const sanitized = realCwd.replace(/[^A-Za-z0-9]/g, '-');
  if (sanitized.length <= 200) return sanitized;

  let hash = 0;
  for (let i = 0; i < realCwd.length; i++) {
    hash = ((hash << 5) - hash + realCwd.charCodeAt(i)) | 0;
  }
  return sanitized.slice(0, 200) + '-' + Math.abs(hash).toString(36);
}
