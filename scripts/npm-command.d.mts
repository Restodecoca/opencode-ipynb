export interface NpmInvocation {
  readonly command: string
  readonly args: string[]
}
export const npmInvocation: (
  args: ReadonlyArray<string>,
  platform?: string,
  comspec?: string
) => NpmInvocation
