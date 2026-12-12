import { TunakoApp } from '@tunako/react';
import { BrowserRouter, Route, Routes } from 'react-router';
import { Admin } from './admin';
import { Browser } from './browser';
import { FilePage } from './filepage';
import { Favorites, Recents, Resolve, Search, SharedWithMe, Trash } from './lists';
import { Shell } from './shell';
import { UploadProvider } from './uploads';

export function App() {
  return (
    // The router lives INSIDE TunakoApp: the kit rewrites the URL after the sign-in callback
    // (`history.replaceState`) before it renders its children, so the router starts on the final URL.
    // Outside, it would read `/callback` at mount and stay there, blank ("No routes matched").
    <TunakoApp>
      <BrowserRouter>
        <UploadProvider>
          <Routes>
            <Route element={<Shell />}>
              <Route index element={<Browser />} />
              <Route path="f/:id" element={<Browser />} />
              <Route path="file/:id" element={<FilePage />} />
              <Route path="shared" element={<SharedWithMe />} />
              <Route path="recents" element={<Recents />} />
              <Route path="favorites" element={<Favorites />} />
              <Route path="trash" element={<Trash />} />
              <Route path="search" element={<Search />} />
              <Route path="admin" element={<Admin />} />
              <Route path="r/*" element={<Resolve />} />
            </Route>
          </Routes>
        </UploadProvider>
      </BrowserRouter>
    </TunakoApp>
  );
}
