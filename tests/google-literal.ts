export const literal = [
  '{"type":"function_call_start","name":"sample.start_process","call_id":5}',
  '{"type":"parameter","key":"timeout_ms","value":5000}',
  '{"type":"parameter_start","key":"command","delimiter":"END_SCRIPT"}',
  'bash script.sh',
  'END_SCRIPT',
  '{"type":"function_call_end","call_id":5}',
].join('\n');

export const incident = (repeat = literal) => [literal, '``` Let me correct that.', repeat, '```'].join('\n');
