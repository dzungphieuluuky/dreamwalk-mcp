const sources = import.meta.glob<string>('./plugins/*.md', { eager: true, query: '?raw', import: 'default' });

export const promptPlugins = Object.keys(sources)
  .sort()
  .map(path => {
    const id = path.slice('./plugins/'.length, -3).replace(/^\d+-/, '');
    const [body, short] = sources[path]!.trim().split('<!-- compact -->');
    const text = body!.trim();
    const heading = text.split('\n', 1)[0]!;
    const title = heading.replace(/^#\s+/, '').replace(/:$/, '');
    return { id, title, text, compact: short?.trim() ? heading + '\n' + short.trim() : text };
  });

export function selectedPlugins(disabled: readonly string[] = []) {
  return promptPlugins.filter(plugin => !disabled.includes(plugin.id));
}
