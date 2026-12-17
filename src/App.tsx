import React from 'react';
import { HashRouter, Routes, Route } from 'react-router-dom';
import Home from './pages/Home';
import MoviePage from './pages/Movie';
import AdminHelper from './pages/AdminHelper';
import UploadPage from './pages/Upload';
import BackgroundUploadBar from './components/BackgroundUploadBar';
import ErrorBoundary from './components/ErrorBoundary';
import { AuthProvider } from './contexts/AuthContext';

const App: React.FC = () => {
  return (
    <AuthProvider>
      <HashRouter>
        <ErrorBoundary>
          <Routes>
            <Route path="/" element={<Home />} />
            <Route path="/movie/:movieId" element={<MoviePage />} />
            <Route path="/upload" element={<UploadPage />} />
            <Route path="/admin-helper" element={<AdminHelper />} />
          </Routes>
          <BackgroundUploadBar />
        </ErrorBoundary>
      </HashRouter>
    </AuthProvider>
  );
};

export default App;
