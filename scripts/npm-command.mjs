export const npmInvocation = (
  args,
  platform = process.platform,
  comspec = process.env.ComSpec
) => {
  if (platform !== "win32") {
    return { command: "npm", args: [...args] }
  }
  return {
    command: comspec !== undefined && comspec.length > 0 ? comspec : "cmd.exe",
    args: ["/d", "/s", "/c", "npm.cmd", ...args]
  }
}
