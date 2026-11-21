import fs from 'node:fs/promises'
import path from 'node:path'

export function backendBuildOptions(root, outDir) {
  return {
    outfile: undefined,
    outdir: outDir,
    entryPoints: { backend: path.join(root, 'src/backend/entry.ts') },
    splitting: true,
    chunkNames: 'backend-[name]-[hash]',
  }
}

export default async function ({ root, outDir }) {
  const pdfRoot = path.join(root, 'node_modules/pdfjs-dist'), pdfTarget = path.join(outDir, 'assets/pdf')
  await fs.mkdir(pdfTarget, { recursive: true })
  await fs.copyFile(path.join(pdfRoot, 'build/pdf.worker.min.mjs'), path.join(pdfTarget, 'pdf.worker.min.mjs'))
  await fs.copyFile(path.join(pdfRoot, 'LICENSE'), path.join(pdfTarget, 'LICENSE'))
  for (const directory of ['cmaps', 'standard_fonts', 'wasm', 'iccs']) await fs.cp(path.join(pdfRoot, directory), path.join(pdfTarget, directory), { recursive: true })
  await fs.mkdir(path.join(outDir, 'assets/licenses'), { recursive: true })
  await fs.copyFile(path.join(root, 'licenses/DeepSeek-LICENSE'), path.join(outDir, 'assets/licenses/DeepSeek-LICENSE'))
  await fs.copyFile(path.join(root, 'licenses/reader-crates.txt'), path.join(outDir, 'assets/licenses/reader-crates.txt'))
  await fs.mkdir(path.join(outDir, 'assets/math'), { recursive: true })
  await fs.copyFile(path.join(root, 'node_modules/katex/LICENSE'), path.join(outDir, 'assets/math/LICENSE'))
  return {
    plugins: [{
      name: 'inline-math-fonts',
      setup(build) {
        build.onLoad({ filter: /[\\/]katex[\\/]dist[\\/]katex\.min\.css$/ }, async ({ path: file }) => {
          let css = await fs.readFile(file, 'utf8')
          for (const match of css.matchAll(/src:([^;}]+)/g)) {
            const font = match[1].match(/url\(([^)]+\.woff2)\)/)?.[1]
            if (!font) throw new Error('Missing KaTeX WOFF2 font')
            const bytes = await fs.readFile(path.join(path.dirname(file), font))
            css = css.replace(match[0], `src:url(data:font/woff2;base64,${bytes.toString('base64')}) format("woff2")`)
          }
          return { contents: css, loader: 'text' }
        })
      }
    }],
    backendOptions: backendBuildOptions(root, outDir)
  }
}
