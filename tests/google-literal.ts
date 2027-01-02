export const literal = [
  '// @dw:run GGLTST #5 {"timeout_ms":5000}',
  'return await mcp.sample.start_process({ command: "bash script.sh" });',
  '// @dw:end GGLTST #5',
].join('\n');

export const incident = (repeat = literal) => [literal, '``` Let me correct that.', repeat, '```'].join('\n');
