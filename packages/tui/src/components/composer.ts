/**
 * T2 compatibility re-export: the verified IME & true-cursor geometry kernel now lives in
 * `../ui/composer/TextEditor.tsx`.
 */
export {
  PLACEHOLDER_LOST,
  TextEditor as Composer,
  clip,
  composerLayout,
  draftHeight,
  inkWidth,
  leftSpan,
  lineSpan,
  placeholderOf,
  rightSpan,
  stepLeft,
  stepRight,
} from '../ui/composer/TextEditor.tsx'
export type { ComposerLayout, ComposerTone, TextEditorProps as ComposerProps } from '../ui/composer/TextEditor.tsx'
