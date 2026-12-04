interface Window {
  bioInfoBuddyDesktop?: {
    platform: 'macos' | 'windows';
    installEnvironment: (id: string) => Promise<void>;
    reader?: import('./file-reading-types').DesktopReader;
    runner?: import('./script-run-types').DesktopRunner;
  };
}
