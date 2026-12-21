import { computed, ref } from 'vue';

export type ThemeMode = 'dark' | 'light';

const STORAGE_KEY = 'st-theme';

function readInitialTheme(): ThemeMode {
  if (typeof document !== 'undefined') {
    const attr = document.documentElement.getAttribute('data-theme');
    if (attr === 'light' || attr === 'dark') return attr;
  }
  try {
    const saved = localStorage.getItem(STORAGE_KEY);
    if (saved === 'light' || saved === 'dark') return saved;
  } catch {
    // Ignore storage access errors
  }
  return 'dark';
}

const currentTheme = ref<ThemeMode>(readInitialTheme());

function applyTheme(mode: ThemeMode): void {
  currentTheme.value = mode;
  if (typeof document !== 'undefined') {
    document.documentElement.setAttribute('data-theme', mode);
    const meta = document.querySelector('meta[name="theme-color"]');
    if (meta) {
      meta.setAttribute('content', mode === 'light' ? '#fafafa' : '#09090b');
    }
  }
  try {
    localStorage.setItem(STORAGE_KEY, mode);
  } catch {
    // Ignore storage quota errors
  }
}

export function useTheme() {
  const isDark = computed(() => currentTheme.value === 'dark');

  function setTheme(mode: ThemeMode): void {
    applyTheme(mode);
  }

  function toggleTheme(): void {
    applyTheme(currentTheme.value === 'dark' ? 'light' : 'dark');
  }

  return {
    theme: currentTheme,
    isDark,
    setTheme,
    toggleTheme,
  };
}
