import React from 'react';

interface PrivacyMaskErrorBoundaryProps {
  children: React.ReactNode;
  fallback?: string;
}

/* Keep rendering failures in the editor from interrupting the rest of the app. */
class PrivacyMaskErrorBoundary extends React.Component<
  PrivacyMaskErrorBoundaryProps,
  { failed: boolean }
> {
  state = { failed: false };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  componentDidCatch(error: Error) {
    console.error('Privacy mask editor failed:', error);
  }

  render() {
    if (this.state.failed) {
      return this.props.fallback ? (
        <div role="alert" style={{ padding: 12 }}>
          {this.props.fallback}
        </div>
      ) : null;
    }
    return this.props.children;
  }
}

export default PrivacyMaskErrorBoundary;
