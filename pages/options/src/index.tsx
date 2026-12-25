import { useEffect } from 'react';
import './index.css';
import { createRoot } from 'react-dom/client';
import Options from '@src/Options';
import Grant from '@src/Grant';
import Consent from '@src/Consent';

const container = document.getElementById('app-container');
if (!container) {
  throw new Error('Could not find #app-container');
}
function Root() {
  useEffect(() => {
    const media = matchMedia('(prefers-color-scheme: dark)');
    const syncTheme = () => {
      document.documentElement.classList.toggle('dark', media.matches);
      document.body.dataset.theme = media.matches ? 'dark' : 'light';
    };
    syncTheme();
    media.addEventListener('change', syncTheme);
    return () => media.removeEventListener('change', syncTheme);
  }, []);
  return location.hash === '#grant' ? <Grant /> : location.hash === '#consent' ? <Consent /> : <Options />;
}

createRoot(container).render(<Root />);
