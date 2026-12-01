/**
 * AppRoutes
 *
 * This component defines the routing structure of the application using React Router.
 */
import { HashRouter, Routes, Route, Navigate } from 'react-router-dom';
import LoadingScreen from './LoadingScreen';
import { useAppSettingsContext } from './context/AppContext';

/* Components */
import App from './App';
import Settings from './Settings';
/* Widgets */
import WidgetHandler from './widget/WidgetHandler';
import WidgetCapabilities from './widget/WidgetCapabilities';
/* Overlays */
import OverlayHandler from './overlay/OverlayHandler';
import OverlayCapabilities from './overlay/OverlayCapabilities';
/* Privacy masks */
import PrivacyMaskHandler from './privacymask/PrivacyMaskHandler';
import PrivacyMaskErrorBoundary from './privacymask/PrivacyMaskErrorBoundary';
/* Draw mode */
import Draw from './draw/Draw';

const AppRoutes = () => {
  const { appSettings } = useAppSettingsContext();

  return (
    <HashRouter>
      <Routes>
        {/* Main application */}
        <Route path="/" element={<LoadingScreen Component={App} />}>
          <Route path="widgets" element={<WidgetHandler />} />
          <Route path="overlays" element={<OverlayHandler />} />
          <Route
            path="privacymasks"
            element={
              <PrivacyMaskErrorBoundary fallback="Privacy mask editor failed. Reopen the page to try again.">
                <PrivacyMaskHandler />
              </PrivacyMaskErrorBoundary>
            }
          />
          {appSettings.experimental && <Route path="draw" element={<Draw />} />}
        </Route>

        {/* Other standalone pages */}
        <Route
          path="/settings"
          element={<LoadingScreen Component={Settings} />}
        />
        <Route
          path="/widgetcapabilities"
          element={<LoadingScreen Component={WidgetCapabilities} />}
        />
        <Route
          path="/overlaycapabilities"
          element={<LoadingScreen Component={OverlayCapabilities} />}
        />

        {/* Fallback */}
        <Route path="*" element={<Navigate to="/" replace />} />
      </Routes>
    </HashRouter>
  );
};

export default AppRoutes;
