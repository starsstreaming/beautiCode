export function canRelink(theme) {
  return theme.missing && theme.local && !theme.builtin && theme.relinkable === true &&
    /^[-a-zA-Z0-9_]+$/.test(theme.id);
}

// ROOT deliberately fails the CLI's absolute-path check until the user replaces
// it. Never include the actual directory in a browser response or clipboard.
export const rootHint = '这是独立主题库。请将 ROOT 替换为启动时指定的绝对目录，保留 --root 参数。';

export function relinkCommand({ host, customRoot }, id, file, confirm = false) {
  const root = customRoot === false ? '' : ' --root "ROOT"';
  const suffix = confirm && !root ? ' --confirm' : '';
  const target = file && !/["`$%\r\n!]/.test(file) ? `"${file}"` : 'PATH';
  return `beauticode-desktop themes relink --host ${host}${root} --id ${id} --file ${target}${suffix}`;
}
