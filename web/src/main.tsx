import '@tunako/ui/styles.css';
import '@tunako/react/styles.css';
import './drive.css';
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { BrowserRouter } from 'react-router';
import { App } from './App';
import { DepositPage, PublicLinkPage } from './public';

// External links open without an account: they never go through the sign-in of TunakoApp.
const [, kind, token] = window.location.pathname.split('/');
const root = createRoot(document.getElementById('root') as HTMLElement);
root.render(
  <StrictMode>
    {kind === 'l' && token ? (
      <PublicLinkPage token={token} />
    ) : kind === 'd' && token ? (
      <DepositPage token={token} />
    ) : (
      <BrowserRouter>
        <App />
      </BrowserRouter>
    )}
  </StrictMode>,
);
