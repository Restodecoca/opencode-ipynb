export interface BundledPackageNotice {
  readonly name: string
  readonly version: string
  readonly license: string
  readonly licenseText: string
}
export const verifyThirdPartyNotices: (
  notices: string,
  packages: ReadonlyArray<BundledPackageNotice>
) => string[]
