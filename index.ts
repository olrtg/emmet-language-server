#!/usr/bin/env node

import match, { MatchedTag } from '@emmetio/html-matcher'
import {
  FileType,
  doComplete,
  expandAbbreviation,
  getEmmetMode,
  getSyntaxType,
  isStyleSheet,
  updateExtensionsPath,
  type FileService,
  type VSCodeEmmetConfig,
} from '@vscode/emmet-helper'
import fs from 'fs'
import path from 'path'
import util from 'util'
import { TextDocument } from 'vscode-languageserver-textdocument'
import {
  ProposedFeatures,
  TextDocumentSyncKind,
  TextDocuments,
  createConnection,
} from 'vscode-languageserver/node'

const connection = createConnection(ProposedFeatures.all)
const documents = new TextDocuments(TextDocument)

interface GlobalConfig extends VSCodeEmmetConfig {
  extensionsPath?: string[]
  includeLanguages?: Record<string, string>
}

let globalConfig: GlobalConfig = {}
let loadingExtensions: Promise<void> | undefined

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

    loadingExtensions = updateExtensionsPath(absolutePaths, fileService)
      .catch((error) => {
        connection.console.error(`Failed to load Emmet extensions: ${error}`)
      })
      .finally(() => {
        loadingExtensions = undefined
      })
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

function getSyntax(editorLanguage: string, tag?: MatchedTag | null) {
  const mapped = globalConfig.includeLanguages?.[editorLanguage]
  const syntax =
    (mapped && getEmmetMode(mapped)) || getEmmetMode(editorLanguage) || 'html'

  if (!tag) return syntax

  // HTML tag and attribute names are case-insensitive, unlike JSX names.
  const isHtml = ['html', 'htmlangular', 'htmldjango'].includes(editorLanguage)
  const normalize = (name: string) => (isHtml ? name.toLowerCase() : name)
  if (normalize(tag.name) !== 'style') return syntax

  const lang = tag.attributes.find(
    (attr) => normalize(attr.name) === 'lang',
  )?.value
  const mode = lang && getEmmetMode(lang.replace(/^['"]|['"]$/g, ''))
  return mode && isStyleSheet(mode) ? mode : 'css'
}

function isLanguageExcluded(editorLanguage: string) {
  return globalConfig.excludeLanguages?.includes(editorLanguage) ?? false
}

connection.onCompletion(async (textDocumentPosition, token) => {
  const document = documents.get(textDocumentPosition.textDocument.uri)

  if (!document) return
  if (isLanguageExcluded(document.languageId)) return

  if (loadingExtensions) {
    const version = document.version
    await loadingExtensions
    if (token.isCancellationRequested || document.version !== version) return
    if (documents.get(document.uri) !== document) return
  }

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

    const syntax = params.options?.syntax ?? getSyntax(params.language)

    return expandAbbreviation(params.abbreviation, {
      syntax,
      type: getSyntaxType(syntax),
      ...params.options,
    })
  },
)

documents.listen(connection)
connection.listen()
