interface Window {
  bioInfoBuddyDesktop?: {
    platform: 'macos' | 'windows';
    installEnvironment: (id: string) => Promise<void>;
    runner?: import('./script-run-types').DesktopRunner;
  };
}
