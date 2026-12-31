import { useFocusEffect } from 'expo-router';
import { useCallback, useState } from 'react';
import { loadSavedSettings } from './storage';

/** The "show sources in replies" setting, re-read whenever the screen comes into focus. */
export function useShowSources(): boolean {
  const [showSources, setShowSources] = useState(true);
  useFocusEffect(useCallback(() => {
    let active = true;
    void loadSavedSettings().then(settings => { if (active) setShowSources(settings.showSources); });
    return () => { active = false; };
  }, []));
  return showSources;
}
