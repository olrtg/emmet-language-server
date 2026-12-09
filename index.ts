#!/usr/bin/env node

import match, { MatchedTag } from '@emmetio/html-matcher'
import evaluate from '@emmetio/math-expression'
import {
  FileType,
  doComplete,
  expandAbbreviation,
  getEmmetMode,
  updateExtensionsPath,
  type FileService,
  type VSCodeEmmetConfig,
} from '@vscode/emmet-helper'
import fs from 'fs'
import path from 'path'
import util from 'util'
import { TextDocument } from 'vscode-languageserver-textdocument'
import {
  CodeAction,
  CodeActionKind,
  ProposedFeatures,
  TextDocumentSyncKind,
  TextDocuments,
  TextEdit,
  createConnection,
} from 'vscode-languageserver/node'

const connection = createConnection(ProposedFeatures.all)
const documents = new TextDocuments(TextDocument)

interface GlobalConfig extends VSCodeEmmetConfig {
  extensionsPath?: string[]
  includeLanguages?: Record<string, string>
}

let globalConfig: GlobalConfig = {}

/**
 * @see {@link https://github.com/microsoft/vscode-emmet-helper/blob/ea184b3b7d6d7ffbc1721b5ce986c8477d420127/src/test/emmetHelper.test.ts#L40-L79}
 */
const fileService: FileService = {
  async readFile(uri) {
    if (uri.scheme !== 'file') {
      throw new Error(`schema ${uri.scheme} is not supported`)
    }

    return await util.promisify(fs.readFile)(uri.fsPath)
  },
  async stat(uri) {
    if (uri.scheme !== 'file') {
      throw new Error(`schema ${uri.scheme} is not supported`)
    }

    return new Promise((c, e) => {
      fs.stat(uri.fsPath, (err, stats) => {
        if (err) {
          if (err.code === 'ENOENT') {
            return c({ type: FileType.Unknown, ctime: -1, mtime: -1, size: -1 })
          } else {
            return e(err)
          }
        }

        let type = FileType.Unknown
        if (stats.isFile()) {
          type = FileType.File
        } else if (stats.isDirectory()) {
          type = FileType.Directory
        } else if (stats.isSymbolicLink()) {
          type = FileType.SymbolicLink
        }

        c({
          type,
          ctime: stats.ctime.getTime(),
          mtime: stats.mtime.getTime(),
          size: stats.size,
        })
      })
    })
  },
}

connection.onInitialize((params) => {
  globalConfig = params.initializationOptions || {}

  if (globalConfig.extensionsPath?.length) {
    const absolutePaths = globalConfig.extensionsPath.map((extensionPath) =>
      path.isAbsolute(extensionPath)
        ? extensionPath
        : path.resolve(extensionPath),
    )

    updateExtensionsPath(absolutePaths, fileService)
  }

  return {
    capabilities: {
      textDocumentSync: TextDocumentSyncKind.Incremental,
      completionProvider: {
        resolveProvider: false,
        triggerCharacters: [
          // NOTE: For cases where is valid to expand emmet abbreviations with
          // special characters
          '!', // eg. `!` and `!!!` snippets in html or `!important` in css
          ':', // eg. `w:` should expand to `width: |;`
          '>', // https://docs.emmet.io/abbreviations/syntax/#child-gt
          '+', // https://docs.emmet.io/abbreviations/syntax/#sibling
          '^', // https://docs.emmet.io/abbreviations/syntax/#climb-up
          '*', // https://docs.emmet.io/abbreviations/syntax/#multiplication
          ')', // https://docs.emmet.io/abbreviations/syntax/#grouping
          '.', // https://docs.emmet.io/abbreviations/syntax/#id-and-class
          ']', // https://docs.emmet.io/abbreviations/syntax/#custom-attributes
          '@', // https://docs.emmet.io/abbreviations/syntax/#changing-numbering-base-and-direction
          '}', // https://docs.emmet.io/abbreviations/syntax/#text
          '/', // for self-closing tags, eg. `div/` should expand to `<div />|`

          // NOTE: For cases where completion is not triggered by typing a
          // single character
          ...'abcdefghijklmnopqrstuvwxyz',

          // NOTE: For cases where completion is not triggered by typing a
          // single character or because numbers cannot be used to trigger
          // completion
          ...'0123456789',
        ],
      },
      codeActionProvider: {
        codeActionKinds: [CodeActionKind.Refactor],
      },
    },
  }
})

function inRange(offset: number, [start, end]: [number, number]) {
  return offset > start && offset < end
}

function isInsideTag(matchedTag: MatchedTag | null, offset: number): boolean {
  if (!matchedTag) return false
  if (inRange(offset, matchedTag.open)) return true
  return matchedTag.close ? inRange(offset, matchedTag.close) : false
}

function isInsideStyleTag(matchedTag: MatchedTag | null): boolean {
  return matchedTag?.name === 'style'
}

function getSyntax(editorLanguage: string, matchedTag: MatchedTag | null) {
  const emmetLanguage = isInsideStyleTag(matchedTag)
    ? 'css'
    : (getEmmetMode(editorLanguage) ?? 'html')

  // If user has configured a mapping for the current language, use that.
  // Eg. { "elixir": "html" }
  if (globalConfig.includeLanguages?.[editorLanguage]) {
    // Fallback to the default language since to protect us against the user
    // mapping to an invalid language
    return (
      getEmmetMode(globalConfig.includeLanguages[editorLanguage]) ??
      emmetLanguage
    )
  }

  return emmetLanguage
}

function isLanguageExcluded(editorLanguage: string) {
  return globalConfig.excludeLanguages?.includes(editorLanguage) ?? false
}

connection.onCompletion((textDocumentPosition) => {
  const document = documents.get(textDocumentPosition.textDocument.uri)

  if (!document) return
  if (isLanguageExcluded(document.languageId)) return

  const position = textDocumentPosition.position
  const text = document.getText()
  const offset = document.offsetAt(position)
  const matchedTag = match(text, offset)

  if (isInsideTag(matchedTag, offset)) return

  const syntax = getSyntax(document.languageId, matchedTag)

  return doComplete(document, position, syntax, globalConfig)
})

connection.onRequest(
  'emmet/expandAbbreviation',
  (params: {
    abbreviation: string
    language: string
    options: Parameters<typeof expandAbbreviation>[1]
  }) => {
    if (isLanguageExcluded(params.language)) return

    const emmetLanguage = getEmmetMode(params.language) ?? 'html'

    const syntax = globalConfig.includeLanguages?.[params.language]
      ? (getEmmetMode(globalConfig.includeLanguages[params.language]) ??
        emmetLanguage)
      : emmetLanguage

    return expandAbbreviation(params.abbreviation, {
      syntax,
      ...params.options,
    })
  },
)

connection.onCodeAction((params): CodeAction[] => {
  const { range, textDocument } = params
  if (range.start.line !== range.end.line) return []
  if (range.start.character === range.end.character) return []

  const document = documents.get(textDocument.uri)
  if (!document) return []

  const selected = document.getText(range).trim()
  if (!selected) return []

  let value: number | null
  try {
    value = evaluate(selected)
  } catch {
    return []
  }
  if (value === null || !Number.isFinite(value)) return []

  const formatted = Number.isInteger(value)
    ? String(value)
    : String(+value.toFixed(4))

  return [
    {
      title: 'Evaluate math expression',
      kind: CodeActionKind.Refactor,
      edit: {
        changes: {
          [textDocument.uri]: [TextEdit.replace(range, formatted)],
        },
      },
    },
  ]
})

documents.listen(connection)
connection.listen()
