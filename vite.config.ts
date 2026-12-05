import { generateIgnorePatterns } from '@totto2727/gitignore-patterns'
import libraryPreset from '@totto2727/oxlint/preset/library'
import { defineConfig } from 'vite-plus'

const ignorePatterns = await generateIgnorePatterns(import.meta.dirname)

export default defineConfig({
  fmt: {
    ignorePatterns,
    arrowParens: 'always',
    experimentalSortImports: {
      ignoreCase: true,
      newlinesBetween: true,
      order: 'asc',
    },
    experimentalSortPackageJson: true,
    jsxSingleQuote: true,
    printWidth: 120,
    proseWrap: 'preserve',
    semi: false,
    singleQuote: true,
  },
  lint: {
    ...libraryPreset,
    ignorePatterns,
    options: { ...libraryPreset.options, typeCheck: true },
    overrides: [
      ...libraryPreset.overrides,
      { files: ['./vite.config.ts'], rules: { 'import/no-default-export': 'off' } },
    ],
  },
  test: { dir: 'src' },
  pack: { entry: { index: 'src/workerd-stacks.ts' }, format: ['esm'], platform: 'neutral', dts: true, clean: true },
  run: {
    tasks: {
      build: {
        command: 'vp pack',
        cache: {
          input: [{ auto: true }, '!dist/**'],
          output: ['dist/**'],
        },
      },
      check: {
        command: 'vp check',
      },
      ci: {
        command: '',
        dependsOn: ['check', 'test', 'build'],
      },
      fix: {
        command: 'vp check --fix',
      },
      test: {
        command: 'vp test run',
      },
    },
  },
})
