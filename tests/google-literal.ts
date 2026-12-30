export const literal = [
  '@@DW_CALL GGLTST {"id":5,"tool":"sample.start_process","timeout_ms":5000}',
  'bash script.sh',
  '@@DW_END GGLTST 5',
].join('\n');

export const incident = (repeat = literal) => [literal, '``` Let me correct that.', repeat, '```'].join('\n');
