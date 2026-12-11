import { createRoot } from 'react-dom/client';
import { chromeInspectorSource, TraceInspector } from '../../../apps/extension/src/sidepanel/TraceInspector';
createRoot(document.getElementById('trace')!).render(<TraceInspector source={chromeInspectorSource()}/>);
