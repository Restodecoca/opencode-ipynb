export type AttachmentResolver = (name: string) => string | null | undefined

export const ATTACHMENT_OMIT_PREFIX = "__opencode_ipynb_omit__:"

export interface Replacement {
  readonly start: number
  readonly end: number
  readonly text: string
}

export interface Definition {
  readonly url: string
  readonly title?: string | null | undefined
  readonly urlStart?: number | undefined
  readonly urlEnd?: number | undefined
}

export interface MarkdownNode {
  type: string
  position?: {
    start: { offset?: number }
    end: { offset?: number }
  }
  url?: string
  alt?: string
  title?: string | null
  identifier?: string
  value?: string
  children?: MarkdownNode[]
}

export interface HtmlImageTag {
  readonly start: number
  readonly end: number
  readonly srcStart: number
  readonly srcEnd: number
  readonly value: string
  readonly quoted: boolean
}

