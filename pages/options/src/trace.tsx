import './index.css';
import { createRoot } from 'react-dom/client';
import { TraceInspector } from '../../../apps/extension/src/sidepanel/TraceInspector';
createRoot(document.getElementById('trace')!).render(<TraceInspector />);
