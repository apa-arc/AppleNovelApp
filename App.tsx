import React, { useEffect, useMemo, useRef, useState } from "react";
import AsyncStorage from "@react-native-async-storage/async-storage";
import * as Updates from "expo-updates";
import Constants from "expo-constants";
import * as FileSystem from "expo-file-system/legacy";
import * as SecureStore from "expo-secure-store";
import type { NovelSource } from "./src/source";
import { parseSourceSubscription } from "./src/source-subscription";
import { normalizeBookAlias, parseBookAliasDictionary } from "./src/book-alias-dictionary";
import { searchNovelSource } from "./src/source-search";
import { rankNovelSearchResults, rankSourcesByPerformance, updateSearchPerformanceMetric, runSearchPool, type SearchPerformanceMetric } from "./src/search-ranking";
import { fetchNovelDetail, fetchNovelChapterList, fetchNovelChapterContent } from "./src/source-catalog";
import { normalizeNovelTitle, type NovelSummary, type NovelSearchPage, type NovelDetail, type NovelChapter } from "./src/novel";
import { lookupQQReaderCover } from "./src/qq-reader-cover";
import { cacheCoverImage } from "./src/cover-cache";
import { compareChapterUpdates } from "./src/subscription";
import { DEFAULT_READER_SETTINGS, normalizeReaderSettings, type PageTurnMode, type ReaderSettings, type ReaderTheme } from "./src/reader-settings";
import { getReadingParagraphIndex, getReadingScrollOffset, splitReadingText, getMatchingReadingParagraphIndex } from "./src/reading-progress";
import { getOrFetchChapterContent, prefetchNextChapters } from "./src/chapter-cache";
import { normalizeReadingHistory, upsertReadingHistory, type ReadingHistoryEntry } from "./src/reading-history";
import { buildSpeakerVoiceMap, splitTextForMultiVoice } from "./src/speaker-assignment";
import { groupGeminiTtsParts, getGeminiVoiceName, GeminiTtsRateLimitError } from "./src/tts/gemini-request";
import { synthesizeGeminiTtsBatch } from "./src/tts/gemini-engine";
import {
  getAudioPlaybackController,
  type AudioPlaybackState,
} from "./src/tts/audio-playback";
import {
  AppState,
  SafeAreaView,
  KeyboardAvoidingView,
  Platform,
  View,
  Text,
  TextInput,
  ScrollView,
  Pressable,
  StatusBar,
  StyleSheet,
  ActivityIndicator,
  Alert,
  Dimensions,
  Modal,
  Share,
  Image,
  Animated,
  Easing,
  PanResponder,
  Linking,
} from "react-native";

type Tab = "书架" | "搜索" | "源" | "我的";
type Book = {
  id: string;
  title: string;
  author: string;
  description: string;
  category: string;
  progress: number;
  color: string;
  coverUrl?: string;
  cachedCoverUri?: string;
  coverCandidates?: string[];
  lastChapter?: string;
  chapterIndex?: number;
  onlineSourceId?: string;
  onlineSourceName?: string;
  onlineSummary?: NovelSummary;
  onlineChapters?: NovelChapter[];
  onlineChapterId?: string;
  onlineLastCheckedAt?: number;
  unreadUpdateCount?: number;
  readerParagraphIndex?: number;
};

const STORAGE_KEY = "@private_novel/books_v1";
const SOURCES_STORAGE_KEY = "@private_novel/sources_v1";
const SUBSCRIPTION_URLS_STORAGE_KEY = "@private_novel/subscription_urls_v1";
const BOOK_ALIAS_MAP_STORAGE_KEY = "@private_novel/book_alias_map_v1";
const DEFAULT_SUBSCRIPTION_URL = "https://raw.githubusercontent.com/apa-arc/Novel-book-source-/main/subscription.json";
function isNewerAppVersion(latest: string, current: string): boolean {
  const parse = (value: string) => value.trim().replace(/^v/i, "").split(/[+-]/)[0].split(".").map((part) => {
    const parsed = Number.parseInt(part, 10);
    return Number.isFinite(parsed) ? parsed : 0;
  });
  const latestParts = parse(latest);
  const currentParts = parse(current);
  for (let index = 0; index < Math.max(latestParts.length, currentParts.length); index += 1) {
    const latestPart = latestParts[index] || 0;
    const currentPart = currentParts[index] || 0;
    if (latestPart !== currentPart) return latestPart > currentPart;
  }
  return false;
}

function formatTtsTime(value: number): string {
  const seconds = Math.max(0, Math.floor(Number.isFinite(value) ? value : 0));
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
}
const READER_SETTINGS_STORAGE_KEY = "@private_novel/reader_settings_v1";
const READING_HISTORY_STORAGE_KEY = "@private_novel/reading_history_v1";
const SEARCH_LOGS_STORAGE_KEY = "@private_novel/search_logs_v1";
const SEARCH_SOURCE_METRICS_STORAGE_KEY = "@private_novel/search_source_metrics_v1";
const SEARCH_HISTORY_STORAGE_KEY = "@private_novel/search_history_v1";
const SHELF_VIEW_STORAGE_KEY = "@private_novel/shelf_view_v1";
const APPEARANCE_STORAGE_KEY = "@private_novel/appearance_v1";
const TTS_SPEAKER_MAP_STORAGE_KEY = "@private_novel/tts_speaker_map_v1";
const GEMINI_TTS_API_KEY_STORAGE_KEY = "applenovel.geminiTts.apiKey";
const GEMINI_TTS_PRIVACY_ACK_KEY = "@private_novel/gemini_tts_privacy_ack_v1";
const TTS_DEFAULT_VOICE_STORAGE_KEY = "@private_novel/tts_default_voice_v1";
const TTS_AUTO_NEXT_CHAPTER_STORAGE_KEY = "@private_novel/tts_auto_next_chapter_v1";
type SearchSourceOption = { summary: NovelSummary; latencyMs: number; chapterCount?: number | null; chapterError?: string };
type SearchNovelGroup = { id: string; title: string; author: string; description: string; coverUrl?: string; cachedCoverUri?: string; sources: SearchSourceOption[] };
type CurrentBookSourceOption = SearchSourceOption & { sourceName: string };
type SearchLogEntry = { id: string; sourceId: string; sourceName: string; keyword: string; ok: boolean; resultCount: number; error?: string; searchedAt: number };
const HOT_SEARCH_TERMS = ["斗罗大陆", "斗破苍穹", "凡人修仙传", "仙逆", "遮天", "诡秘之主", "全职高手"];



function getSourceClient(_source: NovelSource) {
  return undefined;
}

function getOnlineBookId(title: string, author: string): string {
  return "online:" + normalizeNovelTitle(title) + "::" + normalizeNovelTitle(author);
}

function BookCover({ book, grid = false, failedCoverUrls, onCoverError }: {
  book: Book;
  grid?: boolean;
  failedCoverUrls?: Record<string, boolean>;
  onCoverError?: (url: string) => void;
}) {
  const coverUrl = [book.cachedCoverUri, book.coverUrl, ...(book.coverCandidates || []), book.onlineSummary?.coverUrl].find((url): url is string => !!url && !failedCoverUrls?.[url]);
  if (coverUrl) {
    return (
      <Image
        source={{ uri: coverUrl }}
        style={[styles.cover, grid && styles.gridCover]}
        resizeMode="cover"
        onError={() => onCoverError?.(coverUrl)}
      />
    );
  }
  return (
    <View style={[styles.cover, grid && styles.gridCover, { backgroundColor: book.color || "#E5E9DF" }]}>
      <Text style={styles.coverTitle} numberOfLines={3}>{book.title}</Text>
      <View style={styles.coverRule} />
      <Text style={styles.coverAuthor}>{book.author}</Text>
    </View>
  );
}

export default function App() {
  const [tab, setTab] = useState<Tab>("书架");
  const [appearanceMode, setAppearanceMode] = useState<"light" | "dark">("light");
  const appIsDark = appearanceMode === "dark";

  const [shelfView, setShelfView] = useState<"list" | "grid">("grid");
  const autoSubscriptionCheckRef = useRef(false);
  const [query, setQuery] = useState("");
  const [selectedBook, setSelectedBook] = useState<Book | null>(null);
  useEffect(() => {
    AsyncStorage.getItem(TTS_AUTO_NEXT_CHAPTER_STORAGE_KEY).then((value) => {
      if (value === "0") setTtsAutoNextChapter(false);
      else if (value === "1") setTtsAutoNextChapter(true);
    }).catch(() => undefined);
  }, []);

  useEffect(() => {
    AsyncStorage.getItem(TTS_DEFAULT_VOICE_STORAGE_KEY).then((value) => {
      const voiceId = Number(value);
      if (Number.isInteger(voiceId) && voiceId >= 3 && voiceId <= 31) setTtsDefaultVoiceId(voiceId);
    }).catch(() => undefined);
  }, []);

  useEffect(() => {
    if (!selectedBook) return;
    const controller = getAudioPlaybackController();
    return controller.subscribe(setTtsPlaybackState);
  }, [selectedBook?.id]);
  useEffect(() => {
    if (!selectedBook) {
      setTtsSpeakerMap({});
      return;
    }
    AsyncStorage.getItem(`${TTS_SPEAKER_MAP_STORAGE_KEY}:${selectedBook.id}`).then((value) => {
      if (!value) {
        setTtsSpeakerMap({});
        return;
      }
      try {
        const parsed = JSON.parse(value);
        setTtsSpeakerMap(parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {});
      } catch {
        setTtsSpeakerMap({});
      }
    }).catch(() => setTtsSpeakerMap({}));
  }, [selectedBook?.id]);
  const [books, setBooks] = useState<Book[]>([]);
  const [readingHistory, setReadingHistory] = useState<ReadingHistoryEntry[]>([]);
  const [showReadingHistory, setShowReadingHistory] = useState(false);
  const [isLoaded, setIsLoaded] = useState(false);
  useEffect(() => {
    SecureStore.getItemAsync(GEMINI_TTS_API_KEY_STORAGE_KEY).then((key) => {
      setGeminiTtsConfigured(!!key);
    }).catch(() => setGeminiTtsConfigured(false));
  }, []);

  const [chapterIndex, setChapterIndex] = useState(0);
  const [showCatalog, setShowCatalog] = useState(false);
  const [showReaderSettings, setShowReaderSettings] = useState(false);
  const [readerFontSize, setReaderFontSize] = useState(DEFAULT_READER_SETTINGS.fontSize);
  const [readerTheme, setReaderTheme] = useState<ReaderTheme>(DEFAULT_READER_SETTINGS.theme);
  const [readerLineSpacing, setReaderLineSpacing] = useState(DEFAULT_READER_SETTINGS.lineSpacing);
  const [readerParagraphSpacing, setReaderParagraphSpacing] = useState(DEFAULT_READER_SETTINGS.paragraphSpacing);
  const [readerHorizontalPadding, setReaderHorizontalPadding] = useState(DEFAULT_READER_SETTINGS.horizontalPadding);
  const [readerMode, setReaderMode] = useState<PageTurnMode>(DEFAULT_READER_SETTINGS.pageTurnMode);
  const [readerParagraphIndex, setReaderParagraphIndex] = useState(0);
  const [ttsPlaybackState, setTtsPlaybackState] = useState<AudioPlaybackState>({
    playing: false,
    currentTime: 0,
    duration: 0,
    currentIndex: -1,
    trackCount: 0,
    chapterTitle: "",
    finished: false,
  });
  const [ttsGenerating, setTtsGenerating] = useState(false);
  const [ttsProgress, setTtsProgress] = useState(0);
  const [ttsMessage, setTtsMessage] = useState("");
  const [ttsPanelOpen, setTtsPanelOpen] = useState(false);
  const [ttsFullScreenOpen, setTtsFullScreenOpen] = useState(false);
  const [ttsFloatingSide, setTtsFloatingSide] = useState<"left" | "right">("right");
  const [ttsSpeed, setTtsSpeed] = useState(1);
  const [ttsDefaultVoiceId, setTtsDefaultVoiceId] = useState(3);
  const [ttsSpeakerMap, setTtsSpeakerMap] = useState<Record<string, number>>({});
  const [geminiTtsConfigured, setGeminiTtsConfigured] = useState(false);
  const [geminiKeyModalVisible, setGeminiKeyModalVisible] = useState(false);
  const [geminiKeyDraft, setGeminiKeyDraft] = useState("");
  const [geminiKeySaving, setGeminiKeySaving] = useState(false);
  const geminiKeyAfterSaveRef = useRef<(() => void) | null>(null);
  const geminiKeyInputRef = useRef<any>(null);
  const ttsSleepTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [ttsAutoNextChapter, setTtsAutoNextChapter] = useState(true);
  const ttsFloatingPosition = useRef(new Animated.ValueXY({ x: 0, y: 0 })).current;
  const ttsFloatingPositionRef = useRef({ x: 0, y: 0 });
  const ttsFloatingPanResponder = useRef(PanResponder.create({
    onStartShouldSetPanResponder: () => false,
    onMoveShouldSetPanResponder: (_event, gesture) =>
      Math.abs(gesture.dx) > 5 || Math.abs(gesture.dy) > 5,
    onPanResponderMove: (_event, gesture) => {
      const { width, height } = Dimensions.get("window");
      const maxX = Math.max(0, width - 318);
      const maxY = Math.max(0, height - 560);
      const x = Math.max(-maxX, Math.min(0, ttsFloatingPositionRef.current.x + gesture.dx));
      const y = Math.max(-maxY, Math.min(0, ttsFloatingPositionRef.current.y + gesture.dy));
      ttsFloatingPosition.setValue({ x, y });
    },
    onPanResponderRelease: (_event, gesture) => {
      const { width, height } = Dimensions.get("window");
      const maxX = Math.max(0, width - 318);
      const maxY = Math.max(0, height - 560);
      const rawY = Math.max(-maxY, Math.min(0, ttsFloatingPositionRef.current.y + gesture.dy));
      const snapLeft = gesture.moveX < width / 2;
      const target = { x: snapLeft ? -maxX : 0, y: rawY };
      setTtsFloatingSide(snapLeft ? "left" : "right");
      ttsFloatingPositionRef.current = target;
      Animated.spring(ttsFloatingPosition, {
        toValue: target,
        useNativeDriver: false,
        stiffness: 220,
        damping: 24,
        mass: 0.8,
      }).start();
    },
  })).current;
  const ttsGenerationIdRef = useRef(0);
  const ttsRequestControllerRef = useRef<AbortController | null>(null);
  const ttsBookIdRef = useRef<string | null>(null);
  const ttsChapterIndexRef = useRef<number | null>(null);
  const ttsAutoResumeRef = useRef(false);
  const ttsAutoAdvanceReadyRef = useRef(false);
  const ttsAutoResumeChapterRef = useRef<number | null>(null);
  const ttsStartRef = useRef<(() => Promise<void>) | null>(null);
  const [readerChromeVisible, setReaderChromeVisible] = useState(true);
  const readerTapStartRef = useRef<{ x: number; y: number; time: number } | null>(null);
  const [readerContentHeight, setReaderContentHeight] = useState(0);
  const [readerViewportHeight, setReaderViewportHeight] = useState(0);
  const readerScrollRef = useRef<ScrollView | null>(null);
  const pageTurnProgress = useRef(new Animated.Value(0)).current;
  const restoreReaderPositionRef = useRef(false);
  const [sources, setSources] = useState<NovelSource[]>([]);
  const [sourceFilter, setSourceFilter] = useState<"全部" | "成功源" | "失败源">("全部");
  const [sourcesCollapsed, setSourcesCollapsed] = useState(false);
  const [selectedSourceIds, setSelectedSourceIds] = useState<string[]>([]);
  const [testingSourceIds, setTestingSourceIds] = useState<string[]>([]);
  const [sourceTestMessage, setSourceTestMessage] = useState("");
  const [subscriptionUrl, setSubscriptionUrl] = useState(DEFAULT_SUBSCRIPTION_URL);
  const [subscriptionUrlMessage, setSubscriptionUrlMessage] = useState("");
  const [subscriptionLoading, setSubscriptionLoading] = useState(false);
  const defaultSubscriptionAttemptedRef = useRef(false);
  const [onlineQuery, setOnlineQuery] = useState("");
  const [bookAliasMap, setBookAliasMap] = useState<Record<string, string>>({});
  const [searchHistory, setSearchHistory] = useState<string[]>([]);
  const [onlineResults, setOnlineResults] = useState<SearchNovelGroup[]>([]);
  const [failedCoverUrls, setFailedCoverUrls] = useState<Record<string, boolean>>({});
  const [coverRecoveryPulse, setCoverRecoveryPulse] = useState(0);
  const [chapterSortOrder, setChapterSortOrder] = useState<"asc" | "desc">("asc");
  const [selectedSearchNovel, setSelectedSearchNovel] = useState<SearchNovelGroup | null>(null);
  const [selectedSourceId, setSelectedSourceId] = useState<string | null>(null);
  const [showSourcePicker, setShowSourcePicker] = useState(false);
  const [sourcePickerLoading, setSourcePickerLoading] = useState(false);
  const [sourcePickerOptions, setSourcePickerOptions] = useState<CurrentBookSourceOption[]>([]);
  const [sourcePickerMessage, setSourcePickerMessage] = useState("");
  const [switchingSourceId, setSwitchingSourceId] = useState<string | null>(null);
  const [searching, setSearching] = useState(false);
  const [searchSourceMetrics, setSearchSourceMetrics] = useState<Record<string, SearchPerformanceMetric>>({});
  const searchRequestIdRef = useRef(0);
  const catalogRequestIdRef = useRef(0);
  const chapterContentRequestIdRef = useRef(0);
  const qqCoverLookupRef = useRef(new Set<string>());
  const searchRequestControllerRef = useRef<AbortController | null>(null);
  const [searchLogs, setSearchLogs] = useState<SearchLogEntry[]>([]);
  const [showSearchLogs, setShowSearchLogs] = useState(false);
  const [searchLogFilter, setSearchLogFilter] = useState<"成功" | "失败">("成功");
  const [selectedSearchLogIds, setSelectedSearchLogIds] = useState<string[]>([]);
  const [searchMessage, setSearchMessage] = useState("");
  const [searchSummary, setSearchSummary] = useState("");
  const [loadedNovelDetail, setLoadedNovelDetail] = useState<NovelDetail | null>(null);
  const [loadedChapters, setLoadedChapters] = useState<NovelChapter[]>([]);
  const [loadingCatalog, setLoadingCatalog] = useState(false);
  const [catalogMessage, setCatalogMessage] = useState("");
  const [onlineReading, setOnlineReading] = useState(false);
  const [onlineChapterIndex, setOnlineChapterIndex] = useState(0);
  const [onlineChapterContent, setOnlineChapterContent] = useState("");
  const [onlineChapterTitle, setOnlineChapterTitle] = useState("");
  const [loadingOnlineChapter, setLoadingOnlineChapter] = useState(false);
  const [openedFromShelf, setOpenedFromShelf] = useState(false);
  const [checkingSubscription, setCheckingSubscription] = useState(false);
  const [appUpdateAvailable, setAppUpdateAvailable] = useState(false);
  const [appUpdateDownloaded, setAppUpdateDownloaded] = useState(false);
  const [appUpdateBusy, setAppUpdateBusy] = useState(false);
  const [appUpdateStatus, setAppUpdateStatus] = useState("尚未检查");
  const [appUpdateCheckedAt, setAppUpdateCheckedAt] = useState<number | null>(null);
  const [appUpdateDismissed, setAppUpdateDismissed] = useState(false);
  const [appReleaseAvailable, setAppReleaseAvailable] = useState(false);
  const [appReleaseVersion, setAppReleaseVersion] = useState<string | null>(null);
  const [appReleaseUrl, setAppReleaseUrl] = useState<string | null>(null);
  const appUpdateOperationRef = useRef(false);

  const checkForAppUpdate = async (silent = false) => {
    if (__DEV__) {
      setAppUpdateStatus("开发预览模式暂不支持在线更新检查");
      return;
    }
    if (appUpdateOperationRef.current) return;
    appUpdateOperationRef.current = true;
    setAppUpdateBusy(true);
    if (!silent) setAppUpdateStatus("正在检查 OTA 热更新和 GitHub 正式版本…");

    let releaseMessage = "";
    let otaMessage = "";
    let foundRelease = false;
    let foundOta = false;
    const currentVersion = Constants.expoConfig?.version || "0.0.0";

    try {
      const releaseResponse = await fetch("https://api.github.com/repos/apa-arc/AppleNovelApp/releases/latest", {
        headers: {
          Accept: "application/vnd.github+json",
          "X-GitHub-Api-Version": "2022-11-28",
          "Cache-Control": "no-cache",
        },
      });
      if (!releaseResponse.ok) {
        throw new Error(`GitHub 正式版本检查失败（HTTP ${releaseResponse.status}）`);
      }
      const release = await releaseResponse.json() as {
        tag_name?: string;
        html_url?: string;
        draft?: boolean;
        prerelease?: boolean;
      };
      const latestVersion = (release.tag_name || "").replace(/^v/i, "");
      if (!release.draft && !release.prerelease && latestVersion && isNewerAppVersion(latestVersion, currentVersion) && release.html_url) {
        foundRelease = true;
        setAppReleaseAvailable(true);
        setAppReleaseVersion(latestVersion);
        setAppReleaseUrl(release.html_url);
        setAppUpdateDismissed(false);
        releaseMessage = `发现正式版 v${latestVersion}（当前 v${currentVersion}），需要下载 IPA 并重新安装`;
      } else {
        setAppReleaseAvailable(false);
        setAppReleaseVersion(latestVersion || null);
        setAppReleaseUrl(release.html_url || null);
        releaseMessage = latestVersion
          ? `正式版已是最新（v${latestVersion}）`
          : "GitHub 暂无可用正式版本信息";
      }
    } catch (error) {
      releaseMessage = error instanceof Error ? error.message : "GitHub 正式版本检查失败";
    }

    try {
      if (Updates.isEnabled) {
        const result = await Updates.checkForUpdateAsync();
        if (result.isAvailable) {
          foundOta = true;
          setAppUpdateAvailable(true);
          setAppUpdateDismissed(false);
          if (silent) {
            setAppUpdateStatus("发现 OTA 热更新，正在后台下载…");
            const downloaded = await Updates.fetchUpdateAsync();
            if (downloaded.isNew) {
              setAppUpdateDownloaded(true);
              setAppUpdateAvailable(false);
              otaMessage = "OTA 热更新已下载，重启应用即可应用";
            } else {
              otaMessage = "检测到 OTA 更新，但没有新的更新内容";
            }
          } else {
            setAppUpdateDownloaded(false);
            otaMessage = "发现可直接应用的 OTA 热更新";
          }
        } else {
          setAppUpdateAvailable(false);
          setAppUpdateDownloaded(false);
          otaMessage = "当前安装包没有匹配的 OTA 热更新";
        }
      } else {
        otaMessage = "当前安装包未启用 OTA 热更新";
      }
    } catch (error) {
      otaMessage = error instanceof Error ? `OTA 检查失败：${error.message}` : "OTA 检查失败";
    }

    setAppUpdateCheckedAt(Date.now());
    if (foundRelease || foundOta) {
      setAppUpdateDismissed(false);
      setAppUpdateStatus([releaseMessage, otaMessage].filter(Boolean).join("；"));
    } else {
      setAppUpdateStatus([releaseMessage, otaMessage].filter(Boolean).join("；") || "检查完成，未发现更新");
    }

    appUpdateOperationRef.current = false;
    setAppUpdateBusy(false);
  };

  const downloadAppUpdate = async () => {
    if (!Updates.isEnabled || appUpdateOperationRef.current) return;
    appUpdateOperationRef.current = true;
    setAppUpdateBusy(true);
    setAppUpdateStatus("正在下载更新包，请保持网络连接…");
    try {
      const result = await Updates.fetchUpdateAsync();
      if (result.isNew) {
        setAppUpdateDownloaded(true);
        setAppUpdateAvailable(false);
        setAppUpdateStatus("更新包已准备就绪。请立即重启并进入新版本。");
      } else {
        setAppUpdateAvailable(false);
        setAppUpdateStatus("没有需要下载的新内容");
      }
    } catch {
      setAppUpdateStatus("更新下载失败，当前版本仍可继续使用。请检查网络后重试。");
    } finally {
      appUpdateOperationRef.current = false;
      setAppUpdateBusy(false);
    }
  };

  const applyAppUpdate = async () => {
    try {
      await Updates.reloadAsync();
    } catch {
      setAppUpdateStatus("暂时无法重启应用，请关闭后重新打开");
    }
  };

  useEffect(() => {
    let active = true;
    const loadBooks = async () => {
      try {
        const saved = await AsyncStorage.getItem(STORAGE_KEY);
        if (saved && active) {
          const parsed: unknown = JSON.parse(saved);
          if (Array.isArray(parsed)) setBooks((parsed as Book[]).filter((book) => !["1", "2", "3"].includes(book.id)));
        }
        const savedSources = await AsyncStorage.getItem(SOURCES_STORAGE_KEY);
        if (savedSources && active) {
          const parsedSources: unknown = JSON.parse(savedSources);
          if (Array.isArray(parsedSources)) {
            setSources(parsedSources as NovelSource[]);
          } else {
            setSources([]);
          }
        } else if (active) {
          setSources([]);
        }
        const savedAliases = await AsyncStorage.getItem(BOOK_ALIAS_MAP_STORAGE_KEY);
        if (savedAliases && active) {
          const parsedAliases: unknown = JSON.parse(savedAliases);
          if (parsedAliases && typeof parsedAliases === "object" && !Array.isArray(parsedAliases)) {
            const safeAliases: Record<string, string> = Object.create(null);
            for (const [key, value] of Object.entries(parsedAliases as Record<string, unknown>)) {
              if (key === "__proto__" || key === "prototype" || key === "constructor") continue;
              if (typeof value === "string" && value.trim()) safeAliases[key] = value.trim();
            }
            setBookAliasMap(safeAliases);
          }
        }
        const savedSubscriptionUrls = await AsyncStorage.getItem(SUBSCRIPTION_URLS_STORAGE_KEY);
        if (savedSubscriptionUrls && active) {
          const parsedUrls: unknown = JSON.parse(savedSubscriptionUrls);
          if (parsedUrls && typeof parsedUrls === "object") {
            const urls = parsedUrls as { url?: unknown; normal?: unknown };
            const legacySubscriptionUrl = "https://raw.githubusercontent.com/apa-arc/Novel-book-source-/main/app-subscription.json";
            if (typeof urls.url === "string" && urls.url.trim()) {
              setSubscriptionUrl(urls.url === legacySubscriptionUrl ? DEFAULT_SUBSCRIPTION_URL : urls.url);
            } else if (typeof urls.normal === "string" && urls.normal.trim() && urls.normal !== DEFAULT_SUBSCRIPTION_URL) {
              setSubscriptionUrl(urls.normal === legacySubscriptionUrl ? DEFAULT_SUBSCRIPTION_URL : urls.normal);
            } else {
              setSubscriptionUrl(DEFAULT_SUBSCRIPTION_URL);
            }
          }
        }
        const savedShelfView = await AsyncStorage.getItem(SHELF_VIEW_STORAGE_KEY);
        if (active) setShelfView(savedShelfView === "list" ? "list" : "grid");
        const savedAppearance = await AsyncStorage.getItem(APPEARANCE_STORAGE_KEY);
        setAppearanceMode(savedAppearance === "dark" ? "dark" : "light");
        const savedSearchHistory = await AsyncStorage.getItem(SEARCH_HISTORY_STORAGE_KEY);
        if (savedSearchHistory && active) {
          const parsedHistory: unknown = JSON.parse(savedSearchHistory);
          if (Array.isArray(parsedHistory)) {
            const normalizedHistory = parsedHistory.filter((item): item is string => typeof item === "string" && item.trim().length > 0);
            setSearchHistory([...new Set(normalizedHistory.map((item) => item.trim()))].slice(0, 10));
          }
        }
        const savedSearchLogs = await AsyncStorage.getItem(SEARCH_LOGS_STORAGE_KEY);
        if (savedSearchLogs && active) {
          const parsedLogs: unknown = JSON.parse(savedSearchLogs);
          if (Array.isArray(parsedLogs)) setSearchLogs(parsedLogs as SearchLogEntry[]);
        }
        const savedSourceMetrics = await AsyncStorage.getItem(SEARCH_SOURCE_METRICS_STORAGE_KEY);
        if (savedSourceMetrics && active) {
          const parsedMetrics: unknown = JSON.parse(savedSourceMetrics);
          if (parsedMetrics && typeof parsedMetrics === "object" && !Array.isArray(parsedMetrics)) {
            setSearchSourceMetrics(parsedMetrics as Record<string, SearchPerformanceMetric>);
          }
        }
        const savedHistory = await AsyncStorage.getItem(READING_HISTORY_STORAGE_KEY);
        if (savedHistory && active) setReadingHistory(normalizeReadingHistory(JSON.parse(savedHistory)));
        const savedReaderSettings = await AsyncStorage.getItem(READER_SETTINGS_STORAGE_KEY);
        if (savedReaderSettings && active) {
          const settings = normalizeReaderSettings(JSON.parse(savedReaderSettings));
          setReaderFontSize(settings.fontSize);
          setReaderTheme(settings.theme);
          setReaderMode(settings.pageTurnMode);
          setReaderLineSpacing(settings.lineSpacing);
          setReaderParagraphSpacing(settings.paragraphSpacing);
          setReaderHorizontalPadding(settings.horizontalPadding);
        }
      } catch {
        Alert.alert("读取失败", "本地书架数据暂时无法读取，已使用默认书架。");
      } finally {
        if (active) setIsLoaded(true);
      }
    };
    loadBooks();
    return () => {
      active = false;
    };
  }, []);

  useEffect(() => {
    if (!isLoaded) return;
    AsyncStorage.setItem(STORAGE_KEY, JSON.stringify(books)).catch(() => {
      Alert.alert("保存失败", "书架进度暂时未能保存，请检查手机存储空间。");
    });
  }, [books, isLoaded]);

  // Repair missing or broken covers for previously saved online books.
  // Each distinct failure set is attempted once to avoid retry loops.
  const coverRecoveryAttemptsRef = useRef(new Set<string>());
  useEffect(() => {
    if (!isLoaded || !sources.length || !books.length) return;
    let active = true;
    let retryTimer: ReturnType<typeof setTimeout> | undefined;
    const recover = async () => {
      const needsRecovery = books.filter((book) => {
        if (!book.onlineSourceId && !book.onlineSummary) return false;
        const urls = [...new Set([book.coverUrl, ...(book.coverCandidates || []), book.onlineSummary?.coverUrl].filter((url): url is string => !!url))];
        // No cover URL is also a recovery case; otherwise only retry after every known URL failed.
        if (urls.length > 0 && urls.some((url) => !failedCoverUrls[url])) return false;
        const enabledSourceKey = sources.filter((source) => source.enabled).map((source) => source.id).sort().join(",");
        const attemptKey = book.id + ":" + enabledSourceKey + ":" + urls.filter((url) => failedCoverUrls[url]).sort().join("|");
        if (coverRecoveryAttemptsRef.current.has(attemptKey)) return false;
        coverRecoveryAttemptsRef.current.add(attemptKey);
        return true;
      }).slice(0, 3);
      for (const book of needsRecovery) {
        if (!active) return;
        const orderedSources = [
          ...sources.filter((source) => source.enabled && source.id === book.onlineSourceId),
          ...sources.filter((source) => source.enabled && source.id !== book.onlineSourceId),
        ];
        if (!orderedSources.length) continue;
        const searchOutcomes = await runSearchPool(
          orderedSources,
          (source) => searchNovelSource(source, book.title, getSourceClient(source)),
          () => undefined,
          { concurrency: 4, deadlineMs: 18_000, isCancelled: () => !active },
        );
        if (!active) return;
        const targetTitle = normalizeNovelTitle(book.title);
        const targetAuthor = normalizeNovelTitle(book.author);
        const candidates = searchOutcomes.flatMap((outcome) => outcome.ok ? outcome.value.items : [])
          .filter((item) =>
            normalizeNovelTitle(item.title) === targetTitle &&
            (!targetAuthor || normalizeNovelTitle(item.author) === targetAuthor)
          )
          .slice(0, 5);
        // Many sites expose the poster only on the book detail page as og:image,
        // not in search results. Query detail metadata when search has no cover.
        const coverResults = await Promise.allSettled(candidates.map(async (item) => {
          if (item.coverUrl && !failedCoverUrls[item.coverUrl]) return item.coverUrl;
          const source = sources.find((entry) => entry.id === item.sourceId && entry.enabled);
          if (!source) return undefined;
          const detail = await fetchNovelDetail(source, item, getSourceClient(source));
          return detail.coverUrl;
        }));
        if (!active) return;
        const recoveredUrls = [...new Set(coverResults.flatMap((result) =>
          result.status === "fulfilled" && result.value ? [result.value] : []
        ))];
        if (!recoveredUrls.length) continue;
        setBooks((current) => current.map((savedBook) => {
          if (savedBook.id !== book.id) return savedBook;
          const merged = [...new Set([...(savedBook.coverCandidates || []), ...recoveredUrls])];
          return {
            ...savedBook,
            coverCandidates: merged,
            coverUrl: savedBook.coverUrl || recoveredUrls[0],
          };
        }));
      }
      // Continue in small batches so a large shelf is not blocked by the
      // first three books when their sources temporarily return no cover.
      if (needsRecovery.length === 3 && active) {
        retryTimer = setTimeout(() => {
          if (active) setCoverRecoveryPulse((value) => value + 1);
        }, 900);
      }
    };
    void recover();
    return () => {
      active = false;
      if (retryTimer) clearTimeout(retryTimer);
    };
  }, [books, coverRecoveryPulse, failedCoverUrls, isLoaded, sources]);

  useEffect(() => {
    if (!isLoaded) return;
    AsyncStorage.setItem(SUBSCRIPTION_URLS_STORAGE_KEY, JSON.stringify({ url: subscriptionUrl })).catch(() => {
      setSubscriptionUrlMessage("订阅地址保存失败，请稍后重试。");
    });
  }, [subscriptionUrl, isLoaded]);

  useEffect(() => {
    if (!isLoaded) return;
    AsyncStorage.setItem(BOOK_ALIAS_MAP_STORAGE_KEY, JSON.stringify(bookAliasMap)).catch(() => {
      setSubscriptionUrlMessage("别名库缓存保存失败，请稍后重试。");
    });
  }, [bookAliasMap, isLoaded]);

  useEffect(() => {
    if (!isLoaded) return;
    AsyncStorage.setItem(SHELF_VIEW_STORAGE_KEY, shelfView).catch(() => undefined);
  }, [shelfView, isLoaded]);

  useEffect(() => {
    if (!isLoaded) return;
    AsyncStorage.setItem(APPEARANCE_STORAGE_KEY, appearanceMode).catch(() => undefined);
  }, [appearanceMode, isLoaded]);

  useEffect(() => {
    if (!isLoaded) return;
    AsyncStorage.setItem(SEARCH_LOGS_STORAGE_KEY, JSON.stringify(searchLogs.slice(0, 500))).catch(() => undefined);
  }, [searchLogs, isLoaded]);

  useEffect(() => {
    if (!isLoaded) return;
    AsyncStorage.setItem(SEARCH_SOURCE_METRICS_STORAGE_KEY, JSON.stringify(searchSourceMetrics)).catch(() => undefined);
  }, [searchSourceMetrics, isLoaded]);

  useEffect(() => {
    if (!isLoaded) return;
    AsyncStorage.setItem(SEARCH_HISTORY_STORAGE_KEY, JSON.stringify(searchHistory.slice(0, 10))).catch(() => undefined);
  }, [searchHistory, isLoaded]);

  useEffect(() => {
    if (!isLoaded) return;
    AsyncStorage.setItem(READING_HISTORY_STORAGE_KEY, JSON.stringify(readingHistory)).catch(() => {
      Alert.alert("保存失败", "阅读记录暂时未能保存，请检查手机存储空间。");
    });
  }, [readingHistory, isLoaded]);

  useEffect(() => {
    if (!isLoaded) return;
    AsyncStorage.setItem(SOURCES_STORAGE_KEY, JSON.stringify(sources)).catch(() => {
      Alert.alert("保存失败", "书源列表暂时未能保存，请检查手机存储空间。");
    });
  }, [sources, isLoaded]);

  useEffect(() => {
    if (!isLoaded) return;
    const settings: ReaderSettings = normalizeReaderSettings({ fontSize: readerFontSize, theme: readerTheme, pageTurnMode: readerMode, lineSpacing: readerLineSpacing, paragraphSpacing: readerParagraphSpacing, horizontalPadding: readerHorizontalPadding });
    AsyncStorage.setItem(READER_SETTINGS_STORAGE_KEY, JSON.stringify(settings)).catch(() => {
      Alert.alert("保存失败", "阅读设置暂时未能保存，请检查手机存储空间。");
    });
  }, [readerFontSize, readerTheme, readerMode, readerLineSpacing, readerParagraphSpacing, readerHorizontalPadding, isLoaded]);

  useEffect(() => {
    if (!restoreReaderPositionRef.current || readerContentHeight <= 0 || readerViewportHeight <= 0) return;
    if (!onlineReading) return;
    const text = onlineChapterContent;
    const count = splitReadingText(text).length;
    const maxOffset = Math.max(0, readerContentHeight - readerViewportHeight);
    readerScrollRef.current?.scrollTo({ y: getReadingScrollOffset(readerParagraphIndex, count, maxOffset), animated: false });
    restoreReaderPositionRef.current = false;
  }, [readerContentHeight, readerViewportHeight, readerParagraphIndex, onlineReading, onlineChapterContent, chapterIndex, selectedBook?.id]);

  const updateSourceHealth = (sourceId: string, stages: NonNullable<NovelSource["healthStages"]>, level: "完全可用" | "部分可用" | "不可用") => {
    setSources((current) => current.map((item) => item.id === sourceId ? { ...item, healthStatus: level === "完全可用" ? "success" : "failed", healthLevel: level, healthCheckedAt: Date.now(), healthStages: stages, healthMessage: Object.entries(stages).map(([key, value]) => key + "：" + (value.ok ? "通过" : value.message)).join("；") } : item));
  };

  const testOneSource = async (source: NovelSource) => {
    setTestingSourceIds((current) => current.includes(source.id) ? current : [...current, source.id]);
    setSourceTestMessage("正在检测 " + source.name + "…");
    const stages: NonNullable<NovelSource["healthStages"]> = {
      connection: { ok: false, message: "尚未检测" }, search: { ok: false, message: "尚未检测" },
      detail: { ok: false, message: "尚未检测" }, chapters: { ok: false, message: "尚未检测" },
      content: { ok: false, message: "尚未检测" },
    };
    try {
      const runnable = source.enabled ? source : { ...source, enabled: true };
      const { createSourceHttpClient } = await import("./src/source-runtime");
      const client = createSourceHttpClient(runnable);
      try {
        const response = await client.get("searchUrl", runnable.baseUrl);
        stages.connection = { ok: true, message: "HTTP " + response.status };
      } catch (error) {
        stages.connection = { ok: false, message: error instanceof Error ? error.message : "连接失败" };
      }
      if (stages.connection.ok) {
        let summary: NovelSummary | null = null;
        for (const keyword of ["斗罗大陆", "斗破苍穹"]) {
          try {
            const page = await searchNovelSource(runnable, keyword, client);
            if (page.items.length > 0) {
              stages.search = { ok: true, message: "搜索到 " + page.items.length + " 本（" + keyword + "）" };
              summary = page.items[0];
              break;
            }
            stages.search = { ok: false, message: "请求成功但返回 0 本（" + keyword + "）" };
          } catch (error) {
            stages.search = { ok: false, message: error instanceof Error ? error.message : "搜索解析失败" };
          }
        }
        if (summary) {
          try { await fetchNovelDetail(runnable, summary, client); stages.detail = { ok: true, message: "小说详情获取成功" }; }
          catch (error) { stages.detail = { ok: false, message: error instanceof Error ? error.message : "详情获取失败" }; }
          let chapters: NovelChapter[] = [];
          try { chapters = await fetchNovelChapterList(runnable, summary, client); stages.chapters = { ok: true, message: "获取 " + chapters.length + " 章" }; }
          catch (error) { stages.chapters = { ok: false, message: error instanceof Error ? error.message : "目录获取失败" }; }
          if (chapters.length) {
            try {
              const content = await fetchNovelChapterContent(runnable, chapters[0], client);
              if (!content.content.trim()) throw new Error("正文内容为空");
              stages.content = { ok: true, message: "首章正文获取成功（" + content.content.length + " 字符）" };
            } catch (error) { stages.content = { ok: false, message: error instanceof Error ? error.message : "正文获取失败" }; }
          } else stages.content = { ok: false, message: "目录不可用，跳过正文检测" };
        } else {
          stages.detail = { ok: false, message: "无搜索结果，无法检测详情" };
          stages.chapters = { ok: false, message: "无搜索结果，无法检测目录" };
          stages.content = { ok: false, message: "无搜索结果，无法检测正文" };
        }
      } else {
        stages.search = stages.detail = stages.chapters = stages.content = { ok: false, message: "连接失败，未继续检测" };
      }
      const passed = Object.values(stages).filter((stage) => stage.ok).length;
      const level = passed === 5 ? "完全可用" : passed > 0 ? "部分可用" : "不可用";
      updateSourceHealth(source.id, stages, level);
      setSourceTestMessage(source.name + "： " + level + "（" + passed + "/5 项通过）");
    } catch (error) {
      stages.connection = { ok: false, message: error instanceof Error ? error.message : "检测异常" };
      updateSourceHealth(source.id, stages, "不可用");
      setSourceTestMessage(source.name + "：检测异常");
    } finally {
      setTestingSourceIds((current) => current.filter((id) => id !== source.id));
    }
  };

  const filteredSources = sources.filter((source) => sourceFilter === "全部" || (sourceFilter === "成功源" ? source.healthLevel === "完全可用" : source.healthLevel !== "完全可用")).sort((a, b) => Number(b.healthLevel === "完全可用") - Number(a.healthLevel === "完全可用"));
  const exportSourceFailures = async () => {
    const cell = (value: string) => '"' + value.replace(/"/g, '""') + '"';
    const rows = [["书源名称", "失败原因"], ...sources.map((source) => {
      const failures = source.healthStages ? Object.entries(source.healthStages).filter(([, stage]) => !stage.ok).map(([key, stage]) => key + "：" + stage.message) : [];
      const reason = source.healthLevel === "完全可用" ? "无" : failures.join("；") || source.healthMessage || "尚未检测";
      return [source.name, reason];
    })];
    const csv = "\uFEFF" + rows.map((row) => row.map(cell).join(",")).join("\r\n");
    try {
      if (!FileSystem.documentDirectory) throw new Error("无法访问本地文档目录。");
      const uri = FileSystem.documentDirectory + "书源检测结果-" + new Date().toISOString().slice(0, 10) + ".csv";
      await FileSystem.writeAsStringAsync(uri, csv, { encoding: FileSystem.EncodingType.UTF8 });
      await Share.share({ title: "书源检测结果.csv", message: "书源名称与失败原因", url: uri });
    } catch (error) { Alert.alert("导出失败", error instanceof Error ? error.message : "无法生成书源检测文件。"); }
  };
  const testSelectedSources = async () => {
    const targets = sources.filter((source) => selectedSourceIds.includes(source.id));
    if (!targets.length) { Alert.alert("请先选择书源", "勾选书源后再批量测试。"); return; }
    for (const source of targets) await testOneSource(source);
    setSourceTestMessage("批量测试完成，共检测 " + targets.length + " 个书源。");
  };
  const toggleSelectedSource = (id: string) => setSelectedSourceIds((current) => current.includes(id) ? current.filter((item) => item !== id) : [...current, id]);
  const toggleAllVisibleSources = () => {
    const ids = filteredSources.map((source) => source.id);
    setSelectedSourceIds((current) => ids.every((id) => current.includes(id)) ? current.filter((id) => !ids.includes(id)) : [...new Set([...current, ...ids])]);
  };
  const bulkSetSourceEnabled = (enabled: boolean) => setSources((current) => current.map((source) => selectedSourceIds.includes(source.id) ? { ...source, enabled } : source));
  const bulkDeleteSources = () => Alert.alert("删除所选书源", "确定删除选中的 " + selectedSourceIds.length + " 个书源？", [
    { text: "取消", style: "cancel" },
    { text: "删除", style: "destructive", onPress: () => { setSources((current) => current.filter((source) => !selectedSourceIds.includes(source.id))); setSelectedSourceIds([]); } },
  ]);


  const filteredSearchLogs = searchLogs.filter((entry) => entry.ok === (searchLogFilter === "成功"));
  const toggleAllVisibleSearchLogs = () => {
    const ids = filteredSearchLogs.map((entry) => entry.id);
    setSelectedSearchLogIds((current) => ids.length > 0 && ids.every((id) => current.includes(id))
      ? current.filter((id) => !ids.includes(id))
      : [...new Set([...current, ...ids])]);
  };
  const exportSelectedSearchLogs = async () => {
    const selected = filteredSearchLogs.filter((entry) => selectedSearchLogIds.includes(entry.id));
    if (!selected.length) { Alert.alert("请先选择日志", "勾选要导出的搜索记录。"); return; }
    const cell = (value: string) => '"' + value.replace(/"/g, '""') + '"';
    const rows = [["搜索关键词", "书源名称", "搜索状态", "结果数量", "失败原因", "搜索时间"],
      ...selected.map((entry) => [entry.keyword, entry.sourceName, entry.ok ? "成功" : "失败", String(entry.resultCount), entry.error || "", new Date(entry.searchedAt).toLocaleString()])];
    const csv = "\uFEFF" + rows.map((row) => row.map(cell).join(",")).join("\r\n");
    try {
      if (!FileSystem.documentDirectory) throw new Error("无法访问本地文档目录。");
      const uri = FileSystem.documentDirectory + "搜索日志-" + new Date().toISOString().slice(0, 10) + ".csv";
      await FileSystem.writeAsStringAsync(uri, csv, { encoding: FileSystem.EncodingType.UTF8 });
      await Share.share({ title: "搜索日志.csv", message: "所选书源搜索记录", url: uri });
    } catch (error) { Alert.alert("导出失败", error instanceof Error ? error.message : "无法生成搜索日志文件。"); }
  };

  const importSubscriptionFromUrl = async (action: "add" | "update" = "add") => {
    if (subscriptionLoading) return;
    const address = subscriptionUrl.trim();
    setSubscriptionLoading(true);
    setSubscriptionUrlMessage("");
    try {
      const url = new URL(address);
      if (url.protocol !== "https:" || url.username || url.password) throw new Error("订阅地址必须是无账号密码的 HTTPS 公网地址。");
      const host = url.hostname.toLowerCase();
      if (host === "localhost" || host.endsWith(".local") || host.endsWith(".localhost") || /^(10\.|127\.|192\.168\.|169\.254\.)/.test(host) || /^172\.(1[6-9]|2\d|3[01])\./.test(host)) {
        throw new Error("订阅地址不能指向本机或局域网。");
      }
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 15000);
      let response: Response;
      try {
        response = await fetch(url.toString(), {
          method: "GET",
          credentials: "omit",
          redirect: "error",
          signal: controller.signal,
          headers: { Accept: "application/json" },
        });
      } finally {
        clearTimeout(timeout);
      }
      if (!response.ok) throw new Error("订阅下载失败，HTTP " + response.status + "。");
      const length = Number(response.headers.get("content-length") || 0);
      if (length > 2 * 1024 * 1024) throw new Error("订阅文件超过 2 MB 限制。");
      const raw = await response.text();
      if (raw.length > 2 * 1024 * 1024) throw new Error("订阅文件超过 2 MB 限制。");
      const subscription = parseSourceSubscription(raw, "external-json:" + url.host + url.pathname);
      const importedAliases: Record<string, string> = {};
      let aliasRecordCount = 0;
      let aliasCount = 0;
      let aliasConflictCount = 0;
      const ambiguousAliases = new Set<string>();
      for (const aliasSource of subscription.aliasSources) {
        const aliasController = new AbortController();
        const aliasTimeout = setTimeout(() => aliasController.abort(), 15000);
        let aliasResponse: Response;
        try {
          aliasResponse = await fetch(aliasSource.dataUrl, {
            method: "GET", credentials: "omit", redirect: "error", signal: aliasController.signal,
            headers: { Accept: "application/json" },
          });
        } finally {
          clearTimeout(aliasTimeout);
        }
        if (!aliasResponse.ok) throw new Error("别名库下载失败，HTTP " + aliasResponse.status + "。");
        const aliasLength = Number(aliasResponse.headers.get("content-length") || 0);
        if (aliasLength > 1024 * 1024) throw new Error("别名库文件超过 1 MB 限制。");
        const aliasRaw = await aliasResponse.text();
        if (aliasRaw.length > 1024 * 1024) throw new Error("别名库文件超过 1 MB 限制。");
        const parsedDictionary = parseBookAliasDictionary(aliasRaw);
        for (const [key, title] of Object.entries(parsedDictionary.aliases)) {
          if (importedAliases[key] && importedAliases[key] !== title) {
            delete importedAliases[key];
            ambiguousAliases.add(key);
          } else if (!ambiguousAliases.has(key)) {
            importedAliases[key] = title;
          }
        }
        for (const key of parsedDictionary.conflicts) {
          delete importedAliases[key];
          ambiguousAliases.add(key);
        }
        aliasRecordCount += parsedDictionary.recordCount;
        aliasCount += parsedDictionary.aliasCount;
        aliasConflictCount += parsedDictionary.conflictCount;
      }
      if (subscription.compatible.length === 0 && subscription.aliasSources.length === 0) {
        setBookAliasMap({});
        setSubscriptionUrlMessage(subscription.name + " 已连接，但目前没有可导入的兼容书源。" + (subscription.unsupported.length ? " 已跳过 " + subscription.unsupported.length + " 个不兼容条目。" : ""));
        return;
      }
      const importedAt = Date.now();
      // Reconcile this subscription as a complete snapshot: remove entries that
      // were previously imported from this subscription but are no longer listed.
      const currentRemoteIds = new Set(subscription.compatible.map((item) => item.remoteId));
      const next = sources.filter((source) =>
        source.subscriptionId !== subscription.subscriptionId ||
        !source.remoteSourceId ||
        currentRemoteIds.has(source.remoteSourceId)
      );
      const removed = sources.length - next.length;
      let added = 0;
      let updated = 0;
      let skipped = 0;
      for (const item of subscription.compatible) {
        const existingIndex = next.findIndex((source) => source.subscriptionId === subscription.subscriptionId && source.remoteSourceId === item.remoteId);
        const { remoteId, version, ...config } = item;
        if (existingIndex >= 0) {
          const existing = next[existingIndex];
          next[existingIndex] = {
            ...config,
            id: existing.id,
            enabled: existing.enabled,
            importedAt: existing.importedAt,
            subscriptionGroup: "normal",
            subscriptionId: subscription.subscriptionId,
            remoteSourceId: remoteId,
            remoteVersion: version,
          };
          updated++;
        } else if (next.some((source) => source.baseUrl.toLowerCase() === item.baseUrl.toLowerCase())) {
          skipped++;
        } else {
          next.push({
            ...config,
            id: "sub:" + subscription.subscriptionId + ":" + remoteId,
            enabled: true,
            importedAt,
            subscriptionGroup: "normal",
            subscriptionId: subscription.subscriptionId,
            remoteSourceId: remoteId,
            remoteVersion: version,
          });
          added++;
        }
      }
      setSources(next);
      setBookAliasMap(importedAliases);
      const totalAliasConflicts = aliasConflictCount + ambiguousAliases.size;
      setSubscriptionUrlMessage(subscription.name + (action === "add" ? " 添加完成：" : " 更新完成：") + "正文源新增 " + added + "，更新 " + updated + "，移除已下架 " + removed + "，重复跳过 " + skipped + "；别名源 " + subscription.aliasSources.length + " 个，别名记录 " + aliasRecordCount + " 条，别名条目 " + aliasCount + " 条，可用映射 " + Object.keys(importedAliases).length + " 条，冲突 " + totalAliasConflicts + " 条；不兼容 " + subscription.unsupported.length + "。");
    } catch (error) {
      setSubscriptionUrlMessage(error instanceof Error ? error.message : "订阅导入失败，请检查地址和网络。");
    } finally {
      setSubscriptionLoading(false);
    }
  };

  useEffect(() => {
    if (!isLoaded || sources.length > 0 || subscriptionUrl !== DEFAULT_SUBSCRIPTION_URL || defaultSubscriptionAttemptedRef.current) return;
    defaultSubscriptionAttemptedRef.current = true;
    void importSubscriptionFromUrl("add");
  }, [isLoaded, sources.length, subscriptionUrl]);

  const filteredBooks = useMemo(
    () => books.filter((book) =>
      (book.title + book.author + book.category).toLowerCase().includes(query.trim().toLowerCase())
    ),
    [books, query]
  );

  const recoverQQCoverForResult = async (novel: SearchNovelGroup, requestId: number, replaceExisting = false) => {
    if (qqCoverLookupRef.current.has(novel.id)) return;
    qqCoverLookupRef.current.add(novel.id);
    let coverUrl: string | undefined;
    // Search pages can omit posters while detail pages expose og:image.
    // Try up to two exact-matched enabled sources before the QQ cover fallback.
    for (const option of novel.sources.slice(0, 2)) {
      if (requestId !== searchRequestIdRef.current) return;
      const source = sources.find((entry) => entry.id === option.summary.sourceId && entry.enabled);
      if (!source) continue;
      try {
        const detail = await fetchNovelDetail(source, option.summary, getSourceClient(source));
        if (detail.coverUrl) { coverUrl = detail.coverUrl; break; }
      } catch { /* Continue to the next exact-matched source. */ }
    }
    if (!coverUrl) coverUrl = (await lookupQQReaderCover(novel.title, novel.author)) || undefined;
    if (!coverUrl || requestId !== searchRequestIdRef.current) return;
    setOnlineResults((current) => current.map((item) => item.id === novel.id && (replaceExisting || !item.coverUrl)
      ? { ...item, coverUrl, sources: item.sources.map((entry) => entry.summary.coverUrl ? entry : { ...entry, summary: { ...entry.summary, coverUrl } }) }
      : item));
    setSelectedSearchNovel((current) => current?.id === novel.id && (replaceExisting || !current.coverUrl)
      ? { ...current, coverUrl, sources: current.sources.map((entry) => entry.summary.coverUrl ? entry : { ...entry, summary: { ...entry.summary, coverUrl } }) }
      : current);
  };

  // Persist search posters immediately and reuse the same files on the shelf.
  useEffect(() => {
    if (!isLoaded || onlineResults.length === 0) return;
    let active = true;
    const cacheResults = async () => {
      const jobs = onlineResults.filter((item) => !item.cachedCoverUri).map((item) => ({
        id: item.id, title: item.title, author: item.author,
        url: item.coverUrl || item.sources.find((entry) => !!entry.summary.coverUrl)?.summary.coverUrl,
      })).filter((item): item is { id: string; title: string; author: string; url: string } => !!item.url);
      const cached = new Map<string, { uri: string; title: string; author: string }>();
      for (let offset = 0; offset < jobs.length; offset += 4) {
        const batch = await Promise.all(jobs.slice(offset, offset + 4).map(async (job) => ({
          id: job.id, title: job.title, author: job.author, uri: await cacheCoverImage(job.url),
        })));
        if (!active) return;
        for (const result of batch) if (result.uri) cached.set(result.id, { uri: result.uri, title: result.title, author: result.author });
      }
      if (!active || cached.size === 0) return;
      setOnlineResults((current) => current.map((item) => {
        const result = cached.get(item.id);
        return result ? { ...item, cachedCoverUri: result.uri } : item;
      }));
      setSelectedSearchNovel((current) => {
        if (!current) return current;
        const result = cached.get(current.id);
        return result ? { ...current, cachedCoverUri: result.uri } : current;
      });
      setBooks((current) => current.map((book) => {
        const result = [...cached.values()].find((item) => getOnlineBookId(item.title, item.author) === book.id);
        return result ? { ...book, cachedCoverUri: result.uri } : book;
      }));
    };
    void cacheResults();
    return () => { active = false; };
  }, [onlineResults, isLoaded]);

  useEffect(() => {
    if (!isLoaded || books.length === 0) return;
    let active = true;
    const cacheShelfCovers = async () => {
      const jobs = books.filter((book) => !book.cachedCoverUri).map((book) => ({
        id: book.id, url: book.coverUrl || book.coverCandidates?.[0] || book.onlineSummary?.coverUrl,
      })).filter((item): item is { id: string; url: string } => !!item.url && /^https:\/\//i.test(item.url));
      const cached = new Map<string, string>();
      for (let offset = 0; offset < jobs.length; offset += 4) {
        const batch = await Promise.all(jobs.slice(offset, offset + 4).map(async (job) => ({
          id: job.id, uri: await cacheCoverImage(job.url),
        })));
        if (!active) return;
        for (const result of batch) if (result.uri) cached.set(result.id, result.uri);
      }
      if (active && cached.size) setBooks((current) => current.map((book) => cached.has(book.id)
        ? { ...book, cachedCoverUri: cached.get(book.id) }
        : book));
    };
    void cacheShelfCovers();
    return () => { active = false; };
  }, [books, isLoaded]);

  const searchOnlineNovels = async (searchTerm = onlineQuery) => {
    const keyword = searchTerm.trim();
    const requestId = ++searchRequestIdRef.current;
    qqCoverLookupRef.current.clear();
    searchRequestControllerRef.current?.abort();
    const requestController = new AbortController();
    searchRequestControllerRef.current = requestController;
    if (!keyword) {
      setSearchMessage("先输入小说名称再搜索。");
      setOnlineResults([]);
      setSearching(false);
      searchRequestControllerRef.current = null;
      return;
    }
    setSearchHistory((current) => [keyword, ...current.filter((item) => item.toLocaleLowerCase() !== keyword.toLocaleLowerCase())].slice(0, 10));
    const aliasKey = normalizeBookAlias(keyword);
    const resolvedKeyword = bookAliasMap[aliasKey] || keyword;
    const enabledSources = sources.filter((source) => source.enabled);
    if (enabledSources.length === 0) {
      setSearchMessage("还没有启用的书源。请先到「源」页面添加订阅。");
      setOnlineResults([]);
      setSearchSummary("");
      setSearching(false);
      searchRequestControllerRef.current = null;
      return;
    }
    const prioritizedSources = rankSourcesByPerformance(enabledSources, searchSourceMetrics);
    setSearching(true);
    setSearchMessage("");
    setFailedCoverUrls({});
    setSearchSummary((resolvedKeyword !== keyword ? "别名「" + keyword + "」已匹配真实书名「" + resolvedKeyword + "」。" : "") + "正在搜索 " + prioritizedSources.length + " 个书源（最多同时 4 个，单源超时 8 秒）…");
    setOnlineResults([]);

    const groups = new Map<string, SearchNovelGroup>();
    const nextSearchLogs: SearchLogEntry[] = [];
    let completed = 0;
    let failed = 0;
    let foundCount = 0;
    let deadlineReached = false;
    const mergePage = (items: NovelSummary[], latencyMs: number) => {
      items.forEach((item) => {
        const key = [normalizeNovelTitle(item.title), normalizeNovelTitle(item.author)].join("::");
        const existing = groups.get(key);
        const option = { summary: item, latencyMs };
        if (!existing) {
          groups.set(key, { id: key, title: item.title, author: item.author, description: item.description, coverUrl: item.coverUrl, sources: [option] });
        } else {
          if (item.description.length > existing.description.length) existing.description = item.description;
          if (!existing.coverUrl && item.coverUrl) existing.coverUrl = item.coverUrl;
          if (!existing.sources.some((entry) => entry.summary.sourceId === item.sourceId)) existing.sources.push(option);
          existing.sources.sort((a, b) => a.latencyMs - b.latencyMs);
        }
      });
    };

    await runSearchPool(
      prioritizedSources,
      async (source) => searchNovelSource(source, resolvedKeyword, getSourceClient(source), requestController.signal),
      (outcome) => {
        if (requestId !== searchRequestIdRef.current) return;
        completed += 1;
        const source = outcome.source;
        const completedAt = Date.now();
        if (outcome.ok) {
          mergePage(outcome.value.items, outcome.latencyMs);
          foundCount = groups.size;
          nextSearchLogs.push({ id: completedAt + ":" + source.id, sourceId: source.id, sourceName: source.name, keyword, ok: true, resultCount: outcome.value.items.length, searchedAt: completedAt });
        } else {
          failed += 1;
          const reason = outcome.error instanceof Error ? outcome.error.message : String(outcome.error || "搜索请求失败");
          nextSearchLogs.push({ id: completedAt + ":" + source.id, sourceId: source.id, sourceName: source.name, keyword, ok: false, resultCount: 0, error: reason, searchedAt: completedAt });
        }
        setSearchSourceMetrics((current) => ({
          ...current,
          [source.id]: updateSearchPerformanceMetric(current[source.id], source.id, outcome.latencyMs, outcome.ok, outcome.ok ? outcome.value.items.length : 0, completedAt),
        }));
        const currentResults = rankNovelSearchResults([...groups.values()].map((group) => ({
          ...group,
          sources: [...group.sources].sort((a, b) => a.latencyMs - b.latencyMs),
        })), resolvedKeyword);
        setOnlineResults(currentResults);
        setSearchLogs((current) => [...nextSearchLogs.slice(-1), ...current].slice(0, 500));
        setSearchSummary((resolvedKeyword !== keyword ? "别名「" + keyword + "」→「" + resolvedKeyword + "」；" : "") + "已完成 " + completed + "/" + prioritizedSources.length + " 个书源，当前找到 " + foundCount + " 本" + (completed < prioritizedSources.length ? "，其他书源继续搜索…" : "。"));
      },
      {
        concurrency: 4,
        deadlineMs: 18_000,
        isCancelled: () => requestId !== searchRequestIdRef.current,
        onDeadline: () => {
          deadlineReached = true;
          requestController.abort();
        },
      }
    );

    if (requestId !== searchRequestIdRef.current) return;
    setSearching(false);
    searchRequestControllerRef.current = null;
    const success = completed - failed;
    const groupedResults = rankNovelSearchResults([...groups.values()].map((group) => ({
      ...group,
      sources: [...group.sources].sort((a, b) => a.latencyMs - b.latencyMs),
    })), resolvedKeyword);
    setOnlineResults(groupedResults);

    // Some sources omit search-page covers but QQ Reading exposes an official
    // og:image on the exact-matched public book detail page. Process missing
    // posters in small batches so this remains a bounded cover-only fallback.
    const missingCoverResults = groupedResults.filter((item) => !item.coverUrl);
    if (missingCoverResults.length > 0) {
      void (async () => {
        for (let offset = 0; offset < missingCoverResults.length; offset += 3) {
          if (requestId !== searchRequestIdRef.current) return;
          await Promise.all(missingCoverResults.slice(offset, offset + 3).map((item) =>
            recoverQQCoverForResult(item, requestId)
          ));
        }
      })();
    }

    const skipped = prioritizedSources.length - completed;
    setSearchSummary((resolvedKeyword !== keyword ? "别名「" + keyword + "」→「" + resolvedKeyword + "」；" : "") + (deadlineReached
      ? "搜索达到 18 秒上限：成功 " + success + " 个，失败 " + failed + " 个，跳过 " + skipped + " 个书源，共找到 " + groupedResults.length + " 本（已合并重复结果）。"
      : "搜索完成：成功 " + success + " 个，失败 " + failed + " 个书源，共找到 " + groupedResults.length + " 本（已合并重复结果）。"));
    setSearchMessage(groupedResults.length === 0 ? "没有找到结果。可能是书源暂不可用，或该书源返回的格式暂不支持（支持常见 JSON 与已配置规则的 HTML）。" : (deadlineReached ? "已先展示 18 秒内返回的结果；超时书源已停止请求。 " : "") + "已优先展示匹配度较高的结果；其他书源结果已合并。点击小说名称即可获取章节目录。");
  };

  const loadNovelCatalogFor = async (novel: SearchNovelGroup) => {
    const requestId = ++catalogRequestIdRef.current;
    setLoadingCatalog(true);
    setCatalogMessage("");
    setSelectedSourceId(null);
    setLoadedNovelDetail(null);
    setLoadedChapters([]);
    const candidates = [...novel.sources]
      .filter((option) => sources.some((source) => source.id === option.summary.sourceId && source.enabled))
      .sort((a, b) => a.latencyMs - b.latencyMs);
    let lastError = "没有可用的已启用书源。";
    let fallbackDetail: NovelDetail | null = null;
    try {
      for (const option of candidates) {
        if (requestId !== catalogRequestIdRef.current) return;
        const source = sources.find((item) => item.id === option.summary.sourceId && item.enabled);
        if (!source) continue;

        setLoadedNovelDetail(fallbackDetail);
        const applyDetail = (detail: NovelDetail | null) => {
          if (!detail || requestId !== catalogRequestIdRef.current) return;
          if (detail.coverUrl || !fallbackDetail) fallbackDetail = detail;
          setLoadedNovelDetail(detail.coverUrl ? detail : fallbackDetail);
          if (!detail.coverUrl) return;
          setSelectedSearchNovel((current) => current?.id === novel.id ? {
            ...current,
            coverUrl: current.coverUrl || detail.coverUrl,
            sources: current.sources.map((item) => item.summary.sourceId === source.id
              ? { ...item, summary: { ...item.summary, coverUrl: item.summary.coverUrl || detail.coverUrl } }
              : item),
          } : current);
          setOnlineResults((current) => current.map((item) => item.id !== novel.id ? item : ({
            ...item,
            coverUrl: item.coverUrl || detail.coverUrl,
            sources: item.sources.map((entry) => entry.summary.sourceId === source.id
              ? { ...entry, summary: { ...entry.summary, coverUrl: entry.summary.coverUrl || detail.coverUrl } }
              : entry),
          })));
        };

        // Fetch detail metadata independently from the chapter list. This lets
        // og:image render as soon as it arrives, even if a site's TOC is slow.
        const detailPromise = fetchNovelDetail(source, option.summary, getSourceClient(source))
          .then((detail) => { applyDetail(detail); return detail; })
          .catch(() => null);

        try {
          const chapters = await fetchNovelChapterList(source, option.summary, getSourceClient(source));
          if (requestId !== catalogRequestIdRef.current) return;
          if (!chapters.length) throw new Error("该书源没有返回章节目录。");
          setSelectedSourceId(source.id);
          setLoadedChapters(chapters);
          setSelectedSearchNovel((current) => current?.id === novel.id ? {
            ...current,
            coverUrl: current.coverUrl || fallbackDetail?.coverUrl,
            sources: current.sources.map((item) => item.summary.sourceId === source.id
              ? {
                  ...item,
                  summary: { ...item.summary, coverUrl: item.summary.coverUrl || fallbackDetail?.coverUrl },
                  chapterCount: chapters.length,
                  chapterError: undefined,
                }
              : item),
          } : current);
          return;
        } catch (error) {
          if (requestId !== catalogRequestIdRef.current) return;
          if (fallbackDetail) setLoadedNovelDetail(fallbackDetail);
          // Keep usable detail metadata and its poster even when this source's
          // chapter-list endpoint fails; the detail screen can still open.
          lastError = error instanceof Error ? error.message : "书源目录读取失败。";
        }
      }
      if (requestId !== catalogRequestIdRef.current) return;
      setCatalogMessage(candidates.length ? "暂时无法自动获取小说目录，请稍后重试。" : lastError);
    } finally {
      if (requestId === catalogRequestIdRef.current) setLoadingCatalog(false);
    }
  };

  const openSearchNovel = (novel: SearchNovelGroup) => {
    catalogRequestIdRef.current += 1;
    chapterContentRequestIdRef.current += 1;
    setLoadingOnlineChapter(false);
    setSelectedSearchNovel(novel);
    setSelectedSourceId(null);
    setCatalogMessage("");
    void loadNovelCatalogFor(novel);
  };

  const saveOnlineBookToShelf = () => {
    if (!selectedSearchNovel || !selectedSourceId || loadedChapters.length === 0) return;
    const option = selectedSearchNovel.sources.find((item) => item.summary.sourceId === selectedSourceId);
    const source = sources.find((item) => item.id === selectedSourceId && item.enabled);
    if (!option || !source) {
      setCatalogMessage("当前书源不可用，无法加入书架。");
      return;
    }
    const id = getOnlineBookId(selectedSearchNovel.title, selectedSearchNovel.author);
    const coverCandidates = [...new Set([
      selectedSearchNovel.coverUrl,
      loadedNovelDetail?.coverUrl,
      ...selectedSearchNovel.sources.map((entry) => entry.summary.coverUrl),
    ].filter((url): url is string => !!url))];
    setBooks((current) => {
      const existing = current.find((book) => book.id === id);
      const nextBook: Book = {
        id,
        title: selectedSearchNovel.title,
        author: selectedSearchNovel.author,
        description: loadedNovelDetail?.description || selectedSearchNovel.description,
        category: option.summary.category || "网络小说",
        progress: existing?.progress ?? 0,
        color: "#E5E9DF",
        coverUrl: selectedSearchNovel.coverUrl || loadedNovelDetail?.coverUrl || option.summary.coverUrl || existing?.coverUrl || existing?.onlineSummary?.coverUrl,
        cachedCoverUri: selectedSearchNovel.cachedCoverUri || existing?.cachedCoverUri,
        coverCandidates: [...new Set([...coverCandidates, ...(existing?.coverCandidates || [])])],
        lastChapter: existing?.lastChapter || "尚未开始",
        chapterIndex: existing?.chapterIndex ?? 0,
        onlineSourceId: source.id,
        onlineSourceName: source.name,
        onlineSummary: option.summary,
        onlineChapters: loadedChapters,
        onlineChapterId: existing?.onlineChapterId,
      };
      return existing ? current.map((book) => book.id === id ? nextBook : book) : [nextBook, ...current];
    });
    setCatalogMessage("已加入本地书架。下次打开会从上次阅读的章节继续。");
  };

  const addCurrentBookToShelf = () => {
    if (!selectedBook) return;
    setBooks((current) => current.some((book) => book.id === selectedBook.id)
      ? current.map((book) => book.id === selectedBook.id ? { ...book, ...selectedBook } : book)
      : [selectedBook, ...current]);
    Alert.alert("已加入书架", "这本小说已保存到本地书架，之后可以从书架继续阅读。");
  };

  const closeSearchNovel = () => {
    catalogRequestIdRef.current += 1;
    chapterContentRequestIdRef.current += 1;
    setLoadingCatalog(false);
    setLoadingOnlineChapter(false);
    setSelectedSearchNovel(null);
    setSelectedSourceId(null);
    setLoadedNovelDetail(null);
    setLoadedChapters([]);
    setCatalogMessage("");
  };

  const loadSelectedNovelCatalog = async () => {
    if (selectedSearchNovel) await loadNovelCatalogFor(selectedSearchNovel);
  };

  const cancelTtsForChapterSwitch = () => {
    ttsGenerationIdRef.current += 1;
    ttsAutoAdvanceReadyRef.current = false;
    ttsRequestControllerRef.current?.abort();
    ttsRequestControllerRef.current = null;
    setTtsGenerating(false);
    getAudioPlaybackController().clearQueue();
    ttsBookIdRef.current = null;
    ttsChapterIndexRef.current = null;
  };

  const openOnlineChapter = async (chapter: NovelChapter) => {
    const selectedNovelMatchesBook = !selectedBook || selectedSearchNovel?.id === getOnlineBookId(selectedBook.title, selectedBook.author);
    const activeSearchNovel = selectedNovelMatchesBook ? selectedSearchNovel : null;
    const selectedNovelSource = activeSearchNovel?.sources.find((item) => item.summary.sourceId === selectedSourceId);
    const sourceId = selectedNovelSource?.summary.sourceId || selectedBook?.onlineSourceId || activeSearchNovel?.sources[0]?.summary.sourceId || selectedSourceId;
    const summary = selectedNovelSource?.summary || selectedBook?.onlineSummary || activeSearchNovel?.sources.find((item) => item.summary.sourceId === sourceId)?.summary;
    if (!sourceId || !summary) return;
    const activeNovel: SearchNovelGroup = activeSearchNovel || {
      id: getOnlineBookId(summary.title, summary.author),
      title: summary.title,
      author: summary.author,
      description: summary.description,
      coverUrl: summary.coverUrl,
      sources: [{ summary, latencyMs: 0 }],
    };
    const chapterList = loadedChapters.length ? loadedChapters : selectedBook?.onlineChapters || [];
    if (!loadedChapters.length && chapterList.length) setLoadedChapters(chapterList);
    const requestId = ++chapterContentRequestIdRef.current;
    cancelTtsForChapterSwitch();
    const source = sources.find((item) => item.id === sourceId);
    const option = { summary, latencyMs: 0 };
    if (!source || !source.enabled || !option) {
      setLoadingOnlineChapter(false);
      setCatalogMessage("所选书源已不可用，请重新选择书源。");
      return;
    }

    setLoadingOnlineChapter(true);
    setCatalogMessage("");
    try {
      const novelCacheId = activeNovel.id;
      const fetchChapter = (target: NovelChapter) => fetchNovelChapterContent(source, target, getSourceClient(source));
      const result = await getOrFetchChapterContent(novelCacheId, chapter.id, () => fetchChapter(chapter));
      if (requestId !== chapterContentRequestIdRef.current) return;
      void prefetchNextChapters(novelCacheId, chapterList, chapter.index, fetchChapter, 5);
      setOnlineChapterIndex(chapter.index);
      setReaderParagraphIndex(0);
      restoreReaderPositionRef.current = true;
      setReaderContentHeight(0);
      setOnlineChapterContent(result.content);
      setOnlineChapterTitle(result.title || chapter.title);
      setOnlineReading(true);
      const onlineBookId = selectedBook?.id || getOnlineBookId(option.summary.title, option.summary.author);
      const activeDetail = selectedNovelMatchesBook ? loadedNovelDetail : null;
      const readingBook: Book = {
        id: onlineBookId,
        title: option.summary.title,
        author: option.summary.author,
        description: option.summary.description,
        category: option.summary.category || "网络小说",
        progress: Math.round(((chapter.index + 1) / Math.max(1, chapterList.length)) * 100),
        color: "#E5E9DF",
        coverUrl: activeDetail?.coverUrl || option.summary.coverUrl,
        cachedCoverUri: selectedNovelMatchesBook ? selectedSearchNovel?.cachedCoverUri : selectedBook?.cachedCoverUri,
        coverCandidates: [...new Set([activeDetail?.coverUrl, option.summary.coverUrl].filter((url): url is string => !!url))],
        lastChapter: chapter.title,
        chapterIndex: chapter.index,
        readerParagraphIndex: 0,
        onlineSourceId: source.id,
        onlineSourceName: source.name,
        onlineSummary: option.summary,
        onlineChapters: chapterList,
        onlineChapterId: chapter.id,
      };
      setSelectedBook(readingBook);
      setSelectedSourceId(sourceId);
      setSelectedSearchNovel(activeNovel);
      recordReading(readingBook, chapter.title, chapter.index, Math.round(((chapter.index + 1) / Math.max(1, chapterList.length)) * 100));
      setBooks((current) => current.some((book) => book.id === onlineBookId)
        ? current.map((book) => book.id !== onlineBookId ? book : ({
        ...book,
        title: readingBook.title,
        author: readingBook.author,
        description: readingBook.description,
        category: readingBook.category,
        progress: Math.round(((chapter.index + 1) / Math.max(1, chapterList.length)) * 100),
        lastChapter: chapter.title,
        chapterIndex: chapter.index,
        readerParagraphIndex: 0,
        onlineSourceId: source.id,
        onlineSourceName: source.name,
        onlineSummary: option.summary,
        coverUrl: book.coverUrl || activeDetail?.coverUrl || option.summary.coverUrl,
        coverCandidates: [...new Set([...(book.coverCandidates || []), activeDetail?.coverUrl, option.summary.coverUrl].filter((url): url is string => !!url))],
        onlineChapters: chapterList,
        onlineChapterId: chapter.id,
      }))
        : [...current, readingBook]);
      setShowCatalog(false);
      setShowReaderSettings(false);
    } catch (error) {
      if (requestId === chapterContentRequestIdRef.current) {
        setCatalogMessage(error instanceof Error ? error.message : "章节正文获取失败，请尝试其他书源。");
      }
    } finally {
      if (requestId === chapterContentRequestIdRef.current) setLoadingOnlineChapter(false);
    }
  };

  const checkOnlineSubscription = async (book: Book, showNoUpdates = false): Promise<Book | null> => {
    if (!book.onlineSourceId || !book.onlineSummary) return null;
    const source = sources.find((item) => item.id === book.onlineSourceId && item.enabled);
    if (!source) {
      Alert.alert("书源不可用", "这本小说的阅读源已停用或删除，请到书源列表启用后重试。");
      return null;
    }
    setCheckingSubscription(true);
    try {
      const latestChapters = await fetchNovelChapterList(source, book.onlineSummary, getSourceClient(source));
      if (latestChapters.length === 0) throw new Error("书源返回了空目录，已保留原有订阅目录。");
      const previousChapters = book.onlineChapters || [];
      const update = compareChapterUpdates(
        previousChapters,
        latestChapters,
        book.onlineChapterId,
        book.chapterIndex ?? 0
      );
      const currentChapter = latestChapters[update.currentChapterIndex];
      const refreshedBook: Book = {
        ...book,
        onlineChapters: latestChapters,
        onlineChapterId: currentChapter?.id,
        chapterIndex: update.currentChapterIndex,
        lastChapter: currentChapter?.title || book.lastChapter,
        onlineLastCheckedAt: Date.now(),
        unreadUpdateCount: update.newChapters.length > 0 ? update.newChapters.length : (book.unreadUpdateCount || 0),
        progress: latestChapters.length
          ? Math.round(((update.currentChapterIndex + 1) / latestChapters.length) * 100)
          : book.progress,
      };
      setBooks((current) => current.map((item) => item.id === book.id ? refreshedBook : item));
      setSelectedBook((current) => current?.id === book.id ? refreshedBook : current);
      setLoadedChapters(latestChapters);
      setOnlineChapterIndex(update.currentChapterIndex);
      if (update.newChapters.length > 0) {
        // Updates are shown as a quiet badge on the shelf, never as a popup.
      } else if (showNoUpdates) {
        Alert.alert("订阅检查完成", "暂时没有发现新章节，当前目录共 " + latestChapters.length + " 章。");
      }
      return refreshedBook;
    } catch (error) {
      Alert.alert(
        "订阅检查失败",
        (error instanceof Error ? error.message : "暂时无法读取最新目录。") + "\n已保留本地目录，可以稍后重试。"
      );
      return null;
    } finally {
      setCheckingSubscription(false);
    }
  };

  useEffect(() => {
    if (!isLoaded || sources.length === 0 || autoSubscriptionCheckRef.current) return;
    autoSubscriptionCheckRef.current = true;
    const subscribed = books.filter((book) => !!book.onlineSourceId && !!book.onlineSummary && !!book.onlineChapters?.length);
    void (async () => { for (const book of subscribed) await checkOnlineSubscription(book, false); })();
  }, [isLoaded, sources.length]);

  const recordReading = (book: Book, chapterTitle: string, chapterIndexValue: number, progress: number) => {
    setReadingHistory((current) => upsertReadingHistory(current, {
      bookId: book.id, title: book.title, author: book.author, chapterTitle,
      chapterIndex: chapterIndexValue, progress, updatedAt: Date.now(),
    }));
  };

  const removeBookFromShelf = (book: Book) => {
    Alert.alert("移出书架", "确定移出《" + book.title + "》吗？", [
      { text: "取消", style: "cancel" },
      { text: "移出", style: "destructive", onPress: () => {
        setBooks((current) => current.filter((item) => item.id !== book.id));
        setReadingHistory((current) => current.filter((entry) => entry.bookId !== book.id));
      } },
    ]);
  };

  const resumeReadingHistory = (entry: ReadingHistoryEntry) => {
    const book = books.find((item) => item.id === entry.bookId);
    if (!book) { Alert.alert("无法继续阅读", "这本书当前不在书架中，请重新搜索并添加后再继续。"); return; }
    void openBook(book);
  };

  const openBook = async (book: Book) => {

    if (books.some((item) => item.id === book.id)) setBooks((current) => current.map((item) => item.id === book.id ? { ...item, unreadUpdateCount: 0 } : item));
    if (!book.onlineSourceId || !book.onlineSummary || !book.onlineChapters?.length) {
      Alert.alert("暂不支持此书", "这本书没有可用的在线书源。请到搜索页面重新查找并从在线书源打开。");
      return;
    }
    if (book.onlineSourceId && book.onlineSummary && book.onlineChapters?.length) {
      const source = sources.find((item) => item.id === book.onlineSourceId && item.enabled);
      if (!source) {
        Alert.alert("书源不可用", "这本小说保存的书源已停用或删除。请到「书源」页面重新启用，或到「发现」重新选择其他书源。");
        return;
      }
      setOpenedFromShelf(true);
      const summary = book.onlineSummary;
      const initialChapters = book.onlineChapters;
      const initialIndex = Math.min(Math.max(book.chapterIndex ?? 0, 0), initialChapters.length - 1);
      setSelectedSearchNovel({
        id: getOnlineBookId(book.title, book.author),
        title: book.title,
        author: book.author,
        description: book.description,
        sources: [{ summary, latencyMs: 0, chapterCount: initialChapters.length }],
      });
      setSelectedSourceId(source.id);
      setLoadedChapters(initialChapters);
      setLoadedNovelDetail(null);
      setShowCatalog(false);
      setShowReaderSettings(false);
      setOnlineReading(true);
      setOnlineChapterIndex(initialIndex);
      setSelectedBook(book);
      recordReading(book, book.lastChapter || initialChapters[initialIndex]?.title || "尚未开始", initialIndex, book.progress);
      setLoadingOnlineChapter(true);

      // Check the subscribed source every time a saved online novel is opened.
      const refreshedBook = await checkOnlineSubscription(book);
      setBooks((current) => current.map((item) => item.id === book.id ? { ...item, unreadUpdateCount: 0 } : item));
      const chapters = refreshedBook?.onlineChapters || initialChapters;
      const targetIndex = refreshedBook?.chapterIndex ?? initialIndex;
      const targetChapter = chapters[targetIndex] || chapters[0];
      if (!targetChapter) {
        setLoadingOnlineChapter(false);
        Alert.alert("目录为空", "当前没有可打开的章节，请稍后重新检查订阅。");
        return;
      }
      try {
        const novelCacheId = getOnlineBookId(book.title, book.author);
        const fetchChapter = (target: NovelChapter) => fetchNovelChapterContent(source, target, getSourceClient(source));
        const result = await getOrFetchChapterContent(novelCacheId, targetChapter.id, () => fetchChapter(targetChapter));
        void prefetchNextChapters(novelCacheId, chapters, targetChapter.index, fetchChapter, 5);
        setOnlineChapterIndex(targetChapter.index);
        const savedParagraph = refreshedBook?.onlineChapterId === targetChapter.id ? (refreshedBook.readerParagraphIndex ?? 0) : 0;
        setReaderParagraphIndex(savedParagraph);
        restoreReaderPositionRef.current = true;
        setReaderContentHeight(0);
        setOnlineChapterContent(result.content);
        setOnlineChapterTitle(result.title || targetChapter.title);
      } catch (error) {
        Alert.alert("章节加载失败", error instanceof Error ? error.message : "请检查书源后重试。");
        setSelectedBook(null);
        setOnlineReading(false);
      } finally {
        setLoadingOnlineChapter(false);
      }
      return;
    }
    Alert.alert("无法打开", "当前书架记录没有可用的在线章节，请重新搜索并选择可用书源。");
  };

  const closeReader = () => {

    setSelectedBook(null);
    setOnlineReading(false);
    setShowCatalog(false);
    setShowReaderSettings(false);
    if (openedFromShelf) {
      setSelectedSearchNovel(null);
      setSelectedSourceId(null);
      setLoadedNovelDetail(null);
      setLoadedChapters([]);
      setCatalogMessage("");
      setTab("书架");
    }
    setOpenedFromShelf(false);
  };

  const changeChapter = (delta: number) => {
    if (!selectedBook) return;
    const activeIndex = onlineReading ? onlineChapterIndex : chapterIndex;
    if (!onlineReading) return;
    const chapterCount = loadedChapters.length || selectedBook.onlineChapters?.length || 0;
    const next = activeIndex + delta;
    if (next < 0 || next >= chapterCount) return;
    const shouldResumeTts = ttsPlaybackState.playing || ttsGenerating;
    if (shouldResumeTts) {
      ttsAutoResumeRef.current = true;
      ttsAutoResumeChapterRef.current = next;
    }
    if (onlineReading) {
      const chapters = loadedChapters.length ? loadedChapters : selectedBook.onlineChapters || [];
      const chapter = chapters.find((item) => item.index === next) || chapters[next];
      if (chapter) void openOnlineChapter(chapter);
      return;
    }
    return;
  };

  const scanCurrentBookSource = async (book: Book) => {
    const candidates = rankSourcesByPerformance(sources.filter((source) => source.enabled), searchSourceMetrics);
    if (!candidates.length) {
      Alert.alert("没有可用书源", "请先在「源」页面启用订阅源。");
      return;
    }

    setShowSourcePicker(true);
    setSourcePickerLoading(true);
    setSourcePickerOptions([]);
    setSourcePickerMessage("正在扫描这本小说在已启用书源中的匹配结果…");
    const normalizedTitle = normalizeNovelTitle(book.title);
    const matches: CurrentBookSourceOption[] = [];
    let completed = 0;
    let failed = 0;
    let nextIndex = 0;

    const worker = async () => {
      while (nextIndex < candidates.length) {
        const source = candidates[nextIndex++];
        try {
          const startedAt = Date.now();
          const page = await searchNovelSource(source, book.title, getSourceClient(source));
          const latencyMs = Date.now() - startedAt;
          const match = page.items.find((item) => normalizeNovelTitle(item.title) === normalizedTitle)
            || page.items.find((item) => normalizeNovelTitle(item.title).includes(normalizedTitle));
          if (match) {
            matches.push({ summary: match, latencyMs, sourceName: source.name });
            matches.sort((a, b) => a.latencyMs - b.latencyMs);
            setSourcePickerOptions([...matches]);
          }
          setSearchSourceMetrics((current) => ({
            ...current,
            [source.id]: updateSearchPerformanceMetric(current[source.id], source.id, latencyMs, true, page.items.length, Date.now()),
          }));
        } catch {
          failed += 1;
        } finally {
          completed += 1;
          setSourcePickerMessage(`已扫描 ${completed}/${candidates.length} 个书源，找到 ${matches.length} 个匹配来源${failed ? `，${failed} 个请求失败` : ""}。`);
        }
      }
    };

    try {
      await Promise.all(Array.from({ length: Math.min(3, candidates.length) }, () => worker()));
      if (matches.length === 0) {
        setSourcePickerMessage("没有找到匹配的可用来源。可以检查书源是否启用，或稍后重新扫描。");
      } else {
        setSourcePickerMessage(`扫描完成：找到 ${matches.length} 个可选来源。请选择要用于这本书的来源。`);
      }
    } finally {
      setSourcePickerLoading(false);
    }
  };

  const chooseCurrentBookSource = async (book: Book, option: CurrentBookSourceOption) => {
    const source = sources.find((item) => item.id === option.summary.sourceId && item.enabled);
    if (!source) {
      setSourcePickerMessage("这个书源当前未启用，请先到书源管理中启用。");
      return;
    }

    const previousChapterTitle = onlineReading ? onlineChapterTitle : book.lastChapter || "";
    const oldChapterIndex = onlineReading ? onlineChapterIndex : book.chapterIndex || 0;
    const previousParagraphIndex = onlineReading ? readerParagraphIndex : book.readerParagraphIndex || 0;
    const previousChapterContent = onlineReading ? onlineChapterContent : "";
    const shouldResumeTts = ttsPlaybackState.playing || ttsGenerating;
    setSwitchingSourceId(source.id);
    setSourcePickerMessage("正在读取所选来源的目录和当前章节…");

    try {
      const [chapters, detail] = await Promise.all([
        fetchNovelChapterList(source, option.summary, getSourceClient(source)),
        fetchNovelDetail(source, option.summary, getSourceClient(source)).catch(() => null),
      ]);
      if (!chapters.length) throw new Error("该来源没有返回章节目录。");

      const matchedIndex = previousChapterTitle
        ? chapters.findIndex((item) => normalizeNovelTitle(item.title) === normalizeNovelTitle(previousChapterTitle))
        : -1;
      const targetIndex = matchedIndex >= 0
        ? matchedIndex
        : Math.min(Math.max(0, oldChapterIndex), chapters.length - 1);
      const chapter = chapters[targetIndex];
      const content = await fetchNovelChapterContent(source, chapter, getSourceClient(source));
      const targetParagraphIndex = getMatchingReadingParagraphIndex(previousChapterContent, previousParagraphIndex, content.content);

      const allOptions = [...sourcePickerOptions.filter((item) => item.summary.sourceId !== source.id), option]
        .sort((a, b) => a.latencyMs - b.latencyMs);
      const group: SearchNovelGroup = {
        id: getOnlineBookId(option.summary.title, option.summary.author),
        title: option.summary.title,
        author: option.summary.author,
        description: option.summary.description,
        coverUrl: detail?.coverUrl || option.summary.coverUrl,
        sources: allOptions,
      };

      cancelTtsForChapterSwitch();
      if (shouldResumeTts) {
        ttsAutoResumeRef.current = true;
        ttsAutoResumeChapterRef.current = targetIndex;
      }

      const updatedBook: Book = {
        ...book,
        title: option.summary.title,
        author: option.summary.author,
        description: detail?.description || option.summary.description,
        onlineSourceId: source.id,
        onlineSourceName: source.name,
        onlineSummary: option.summary,
        onlineChapters: chapters,
        onlineChapterId: chapter.id,
        chapterIndex: targetIndex,
        lastChapter: chapter.title,
        readerParagraphIndex: targetParagraphIndex,
        coverUrl: book.coverUrl || detail?.coverUrl || option.summary.coverUrl,
        coverCandidates: [...new Set([...(book.coverCandidates || []), detail?.coverUrl, option.summary.coverUrl].filter((url): url is string => !!url))],
        progress: Math.round(((targetIndex + 1) / chapters.length) * 100),
      };

      setSelectedSearchNovel(group);
      setSelectedSourceId(source.id);
      setLoadedNovelDetail(detail);
      setLoadedChapters(chapters);
      setOnlineChapterIndex(targetIndex);
      setOnlineChapterTitle(content.title || chapter.title);
      setOnlineChapterContent(content.content);
      setOnlineReading(true);
      setReaderParagraphIndex(targetParagraphIndex);
      setReaderContentHeight(0);
      restoreReaderPositionRef.current = true;
      setSelectedBook(updatedBook);
      setBooks((current) => current.some((item) => item.id === updatedBook.id)
        ? current.map((item) => item.id === updatedBook.id ? updatedBook : item)
        : [...current, updatedBook]);
      recordReading(updatedBook, chapter.title, targetIndex, updatedBook.progress);
      setShowCatalog(false);
      setShowSourcePicker(false);
      setTtsMessage(`已切换并保存书源：${source.name} · ${chapter.title}`);
    } catch (error) {
      setSourcePickerMessage(error instanceof Error ? error.message : "切换书源失败，请选择其他来源。");
    } finally {
      setSwitchingSourceId(null);
    }
  };

  useEffect(() => {
    if (!ttsPlaybackState.finished || !ttsAutoNextChapter || !selectedBook || !ttsAutoAdvanceReadyRef.current) return;
    const activeIndex = onlineReading ? onlineChapterIndex : chapterIndex;
    if (ttsBookIdRef.current !== selectedBook.id || ttsChapterIndexRef.current !== activeIndex) return;
    if (loadingOnlineChapter || showCatalog) return;
    if (!onlineReading) return;
    const chapterCount = loadedChapters.length || selectedBook.onlineChapters?.length || 0;
    const nextIndex = activeIndex + 1;
    if (nextIndex >= chapterCount) {
      setTtsMessage("本书已读完");
      return;
    }
    ttsAutoAdvanceReadyRef.current = false;
    ttsAutoResumeRef.current = true;
    ttsAutoResumeChapterRef.current = nextIndex;
    setTtsMessage("本章播放完成，正在准备下一章…");
    changeChapter(1);
  }, [
    ttsPlaybackState.finished,
    ttsAutoNextChapter,
    selectedBook?.id,
    onlineReading,
    onlineChapterIndex,
    chapterIndex,
    loadedChapters.length,
    loadingOnlineChapter,
    showCatalog,
  ]);

  useEffect(() => {
    if (!ttsAutoResumeRef.current || !selectedBook || loadingOnlineChapter) return;
    const currentIndex = onlineReading ? onlineChapterIndex : chapterIndex;
    const targetIndex = ttsAutoResumeChapterRef.current;
    if (targetIndex === null) return;
    if (currentIndex !== targetIndex) {
      ttsAutoResumeRef.current = false;
      ttsAutoResumeChapterRef.current = null;
      setTtsMessage("下一章加载失败，自动续播已暂停");
      return;
    }
    if (onlineReading && !onlineChapterContent.trim()) return;
    ttsAutoResumeRef.current = false;
    ttsAutoResumeChapterRef.current = null;
    void ttsStartRef.current?.();
  }, [
    selectedBook?.id,
    loadingOnlineChapter,
    onlineReading,
    onlineChapterIndex,
    chapterIndex,
    onlineChapterContent,
  ]);

  if (!isLoaded) {
    return (
      <SafeAreaView style={[styles.safe, styles.loading]}>
        <ActivityIndicator size="large" color="#65745D" />
        <Text style={styles.loadingText}>正在打开你的书架…</Text>
      </SafeAreaView>
    );
  }

  if (showSearchLogs && !selectedBook && !selectedSearchNovel) {
    return (
      <SafeAreaView style={[styles.safe, appIsDark && styles.appDarkBackground]}>
        <StatusBar barStyle={appIsDark ? "light-content" : "dark-content"} />
              <Modal visible={showSearchLogs} animationType="slide" onRequestClose={() => setShowSearchLogs(false)}>
                <SafeAreaView style={[styles.safe, appIsDark && styles.appDarkBackground]}>
                  <View style={[styles.topBar, appIsDark && styles.darkTopBar]}>
                    <Pressable onPress={() => setShowSearchLogs(false)}><Text style={[styles.backText, appIsDark && styles.darkPrimaryText]}>返回</Text></Pressable>
                    <Text style={[styles.pageTitle, appIsDark && styles.darkPrimaryText]}>搜索日志</Text>
                    <Pressable onPress={exportSelectedSearchLogs}><Text style={styles.sourceActionText}>导出</Text></Pressable>
                  </View>
                  <View style={{ flexDirection: "row", gap: 10, paddingHorizontal: 18, paddingVertical: 12 }}>
                    {(["成功", "失败"] as const).map((filter) => (
                      <Pressable key={filter} onPress={() => { setSearchLogFilter(filter); setSelectedSearchLogIds([]); }} style={[styles.sourceFilterButton, { flex: 1, alignItems: "center" }, searchLogFilter === filter && styles.sourceFilterActive]}>
                        <Text style={[styles.sourceFilterText, searchLogFilter === filter && styles.sourceFilterTextActive]}>{filter === "成功" ? "搜索成功" : "搜索失败"}（{searchLogs.filter((entry) => entry.ok === (filter === "成功")).length}）</Text>
                      </Pressable>
                    ))}
                  </View>
                  <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", paddingHorizontal: 20, paddingBottom: 10 }}>
                    <Pressable onPress={toggleAllVisibleSearchLogs}><Text style={styles.sourceActionText}>{filteredSearchLogs.length > 0 && filteredSearchLogs.every((entry) => selectedSearchLogIds.includes(entry.id)) ? "取消全选" : "全选"}</Text></Pressable>
                    <Text style={[styles.note, appIsDark && styles.darkMutedText]}>已选 {selectedSearchLogIds.length} 条</Text>
                  </View>
                  <ScrollView contentContainerStyle={{ paddingHorizontal: 18, paddingBottom: 30 }}>
                    {filteredSearchLogs.length === 0 ? <Text style={[styles.emptyText, { marginTop: 24 }]}>暂无{searchLogFilter === "成功" ? "成功" : "失败"}搜索记录。</Text> : filteredSearchLogs.map((entry) => (
                      <Pressable key={entry.id} onPress={() => setSelectedSearchLogIds((current) => current.includes(entry.id) ? current.filter((id) => id !== entry.id) : [...current, entry.id])} style={[styles.sourceItem, appIsDark && styles.darkCard]}>
                        <Text style={[styles.sourceSelectText, { marginRight: 10 }]}>{selectedSearchLogIds.includes(entry.id) ? "☑" : "□"}</Text>
                        <View style={styles.sourceItemInfo}>
                          <Text style={[styles.sourceItemTitle, appIsDark && styles.darkPrimaryText]}>{entry.sourceName}</Text>
                          <Text style={[styles.sourceItemUrl, appIsDark && styles.darkMutedText]}>关键词：{entry.keyword} · 结果：{entry.resultCount} 本</Text>
                          {!!entry.error && <Text style={[styles.sourceItemStatus, { color: "#A66D62" }]}>{entry.error}</Text>}
                          <Text style={[styles.sourceItemUrl, appIsDark && styles.darkMutedText]}>{new Date(entry.searchedAt).toLocaleString()}</Text>
                        </View>
                        <Text style={{ color: entry.ok ? "#65745D" : "#A66D62", fontWeight: "700" }}>{entry.ok ? "成功" : "失败"}</Text>
                      </Pressable>
                    ))}
                  </ScrollView>
                </SafeAreaView>
              </Modal>
      </SafeAreaView>
    );
  }

  if (showReadingHistory && !selectedBook && !selectedSearchNovel) {
    return (
      <SafeAreaView style={[styles.safe, appIsDark && styles.appDarkBackground]}>
        <StatusBar barStyle={appIsDark ? "light-content" : "dark-content"} />

        <View style={[styles.detailHeader, appIsDark && styles.darkTopBar]}>
          <Pressable onPress={() => setShowReadingHistory(false)}><Text style={[styles.backText, appIsDark && styles.darkSecondaryText]}>‹ 返回我的</Text></Pressable>
          <Text style={[styles.readerHeaderTitle, appIsDark && styles.darkSecondaryText]}>最近阅读</Text>
          <View style={{ width: 64 }} />
        </View>
        <ScrollView contentContainerStyle={styles.pageContent}>
          <View style={styles.sectionHeading}>
            <Text style={[styles.sectionTitle, appIsDark && styles.darkPrimaryText]}>最近阅读</Text>
            <View style={{ flexDirection: "row", alignItems: "center", gap: 10 }}>
              <Text style={[styles.sectionMeta, appIsDark && styles.darkMutedText]}>{readingHistory.length} 条记录</Text>
              {readingHistory.length > 0 && <Pressable onPress={() => Alert.alert("清空阅读记录", "只清除阅读历史，不会删除书架中的小说。", [{ text: "取消", style: "cancel" }, { text: "清空", style: "destructive", onPress: () => setReadingHistory([]) }])}><Text style={styles.sourceActionText}>清空</Text></Pressable>}
            </View>
          </View>
          {readingHistory.length === 0 ? <Text style={styles.emptyText}>还没有阅读记录，打开一本小说后会自动记录。</Text> : readingHistory.map((entry) => (
            <Pressable key={entry.bookId} style={[styles.historyRow, appIsDark && styles.darkCard]} onPress={() => resumeReadingHistory(entry)}>
              <View style={styles.historyInfo}>
                <Text style={[styles.bookTitle, appIsDark && styles.darkPrimaryText]}>{entry.title}</Text>
                <Text style={[styles.bookAuthor, appIsDark && styles.darkSecondaryText]}>{entry.author} · {entry.chapterTitle}</Text>
                <View style={styles.progressTrack}><View style={[styles.progressFill, { width: `${entry.progress}%` as `${number}%` }]} /></View>
                <Text style={[styles.progressText, appIsDark && styles.darkMutedText]}>已读 {entry.progress}% · {new Date(entry.updatedAt).toLocaleString()}</Text>
              </View>
              <Text style={styles.chevron}>›</Text>
            </Pressable>
          ))}
        </ScrollView>
      </SafeAreaView>
    );
  }

  if (selectedSearchNovel && !selectedBook) {
    const detailChapters = [...loadedChapters].sort((a, b) => chapterSortOrder === "asc" ? a.index - b.index : b.index - a.index);
    const detailCoverUrl = [selectedSearchNovel.cachedCoverUri, loadedNovelDetail?.coverUrl, selectedSearchNovel.coverUrl, ...selectedSearchNovel.sources.map((entry) => entry.summary.coverUrl)].find((url): url is string => !!url && !failedCoverUrls[url]);
    return (
      <SafeAreaView style={[styles.safe, appIsDark && styles.appDarkBackground]}>
        <StatusBar barStyle={appIsDark ? "light-content" : "dark-content"} />
        <View style={[styles.detailHeader, appIsDark && styles.darkTopBar]}>
          <Pressable onPress={closeSearchNovel}><Text style={[styles.backText, appIsDark && styles.darkSecondaryText]}>‹ 返回搜索</Text></Pressable>
          <Text style={[styles.readerHeaderTitle, appIsDark && styles.darkSecondaryText]}>小说详情</Text>
          <View style={{ width: 64 }} />
        </View>
        <ScrollView contentContainerStyle={styles.pageContent}>
          <View style={[styles.detailHero, appIsDark && styles.darkCard, { flexDirection: "row", alignItems: "center", gap: 16 }]}>
            {detailCoverUrl ? (
              <Image source={{ uri: detailCoverUrl }} style={{ width: 104, height: 142, borderRadius: 10, backgroundColor: "#EAE9E1" }} resizeMode="cover" onError={() => setFailedCoverUrls((current) => ({ ...current, [detailCoverUrl]: true }))} />
            ) : (
              <View style={{ width: 104, height: 142, borderRadius: 10, backgroundColor: "#DDE4D6", alignItems: "center", justifyContent: "center", padding: 9 }}>
                <Text style={{ color: "#394336", fontWeight: "800", textAlign: "center" }} numberOfLines={4}>{selectedSearchNovel.title}</Text>
              </View>
            )}
            <View style={{ flex: 1 }}>
              <Text style={[styles.detailTitle, appIsDark && styles.darkPrimaryText]}>{loadedNovelDetail?.title || selectedSearchNovel.title}</Text>
              <Text style={[styles.detailAuthor, appIsDark && styles.darkSecondaryText]}>作者：{loadedNovelDetail?.author || selectedSearchNovel.author || "未知作者"}</Text>
              {!!loadedNovelDetail?.status && <Text style={[styles.detailAuthor, appIsDark && styles.darkSecondaryText]}>{loadedNovelDetail.status === "completed" ? "已完结" : loadedNovelDetail.status === "serializing" ? "连载中" : "状态未知"}</Text>}
              {!!loadedNovelDetail?.wordCount && <Text style={[styles.detailAuthor, appIsDark && styles.darkSecondaryText]}>{loadedNovelDetail.wordCount.toLocaleString()} 字</Text>}
            </View>
          </View>
          <View style={[styles.detailSection, appIsDark && styles.darkCard]}>
            <Text style={[styles.sourceTitle, appIsDark && styles.darkPrimaryText]}>小说介绍</Text>
            <Text style={[styles.detailDescription, appIsDark && styles.darkSecondaryText]}>{loadedNovelDetail?.description || selectedSearchNovel.description || "暂未获取到小说介绍。"}</Text>
          </View>
          {loadingCatalog && <View style={styles.searchLoading}><ActivityIndicator color="#65745D" /><Text style={[styles.note, appIsDark && styles.darkMutedText]}>正在获取作者介绍和章节目录…</Text></View>}
          {!!catalogMessage && !loadingCatalog && (
            <View style={[styles.detailSection, appIsDark && styles.darkCard]}>
              <Text style={[styles.searchFeedback, appIsDark && styles.darkMutedText]}>{catalogMessage}</Text>
              <Pressable style={[styles.onlineSearchButton, appIsDark && styles.darkAccentButton]} onPress={() => void loadSelectedNovelCatalog()}>
                <Text style={styles.importButtonText}>重新获取详情和目录</Text>
              </Pressable>
            </View>
          )}
          {!!loadedChapters.length && (
            <>
              <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", marginTop: 8 }}>
                <View>
                  <Text style={[styles.sourceTitle, appIsDark && styles.darkPrimaryText]}>章节目录</Text>
                  <Text style={[styles.note, appIsDark && styles.darkMutedText]}>共 {loadedChapters.length} 章</Text>
                </View>
                <View style={{ flexDirection: "row", gap: 8 }}>
                  <Pressable style={[styles.themeButton, chapterSortOrder === "asc" && styles.modeButtonActive]} onPress={() => setChapterSortOrder("asc")}><Text style={styles.fontButtonText}>正序</Text></Pressable>
                  <Pressable style={[styles.themeButton, chapterSortOrder === "desc" && styles.modeButtonActive]} onPress={() => setChapterSortOrder("desc")}><Text style={styles.fontButtonText}>倒序</Text></Pressable>
                </View>
              </View>
              <View style={{ flexDirection: "row", gap: 10 }}>
                <Pressable style={[styles.catalogLoadButton, { flex: 1 }]} onPress={() => void openOnlineChapter(detailChapters[0])} disabled={loadingOnlineChapter}>
                  <Text style={styles.importButtonText}>{loadingOnlineChapter ? "正在打开…" : "从第一章开始"}</Text>
                </Pressable>
                <Pressable style={[styles.catalogLoadButton, { flex: 1, backgroundColor: "#EEF0E9" }, appIsDark && styles.darkCard]} onPress={saveOnlineBookToShelf}>
                  <Text style={[styles.fontButtonText]}>{books.some((book) => book.id === getOnlineBookId(selectedSearchNovel.title, selectedSearchNovel.author)) ? "更新书架" : "加入书架"}</Text>
                </Pressable>
              </View>
              {detailChapters.map((chapter, index) => (
                <Pressable key={chapter.id} onPress={() => void openOnlineChapter(chapter)} disabled={loadingOnlineChapter} style={[styles.chapterRow, appIsDark && styles.darkCard]}>
                  <Text style={[styles.chapterRowTitle, appIsDark && styles.darkPrimaryText]}>{chapter.title}</Text>
                  <Text style={styles.chapterRowMeta}>{index + 1}</Text>
                </Pressable>
              ))}
            </>
          )}
          {loadingOnlineChapter && <ActivityIndicator color="#65745D" style={{ marginVertical: 12 }} />}
        </ScrollView>
      </SafeAreaView>
    );
  }

  if (selectedBook) {
    const currentBook = books.find((book) => book.id === selectedBook.id) || selectedBook;
    const activeChapter = { title: onlineChapterTitle, content: onlineChapterContent };
    const activeChapterIndex = onlineReading ? onlineChapterIndex : chapterIndex;
    const activeChapterCount = loadedChapters.length || currentBook.onlineChapters?.length || 0;
    const activeReadingText = activeChapter.content;
    const readingParagraphs = splitReadingText(activeReadingText);
    const readerBackground = readerTheme === "night" ? "#20231F" : readerTheme === "green" ? "#E8EFE3" : readerTheme === "gray" ? "#E9EAEC" : "#F8F7F3";
    const readerTextColor = readerTheme === "night" ? "#E6E3D9" : readerTheme === "green" ? "#3F4A3B" : readerTheme === "gray" ? "#41464D" : "#45453D";
    const readingProgressPercent = Math.min(100, Math.max(0, Math.round(((activeChapterIndex + (readingParagraphs.length > 1 ? readerParagraphIndex / (readingParagraphs.length - 1) : 0)) / Math.max(1, activeChapterCount)) * 100)));
    const readerScrollOffset = getReadingScrollOffset(readerParagraphIndex, readingParagraphs.length, Math.max(0, readerContentHeight - readerViewportHeight));
    const readerMaxScrollOffset = Math.max(0, readerContentHeight - readerViewportHeight);
    const turnReaderPage = (nextOffset: number, direction: number) => {
      const targetOffset = Math.max(0, Math.min(readerMaxScrollOffset, nextOffset));
      if (readerMode !== "simulation" && readerMode !== "cover") {
        readerScrollRef.current?.scrollTo({ y: targetOffset, animated: readerMode !== "none" });
        return;
      }
      pageTurnProgress.stopAnimation();
      pageTurnProgress.setValue(0);
      Animated.timing(pageTurnProgress, {
        toValue: direction,
        duration: readerMode === "simulation" ? 260 : 210,
        easing: Easing.out(Easing.cubic),
        useNativeDriver: true,
      }).start(({ finished }) => {
        if (!finished) return;
        readerScrollRef.current?.scrollTo({ y: targetOffset, animated: false });
        pageTurnProgress.setValue(-direction);
        Animated.timing(pageTurnProgress, {
          toValue: 0,
          duration: readerMode === "simulation" ? 260 : 210,
          easing: Easing.out(Easing.cubic),
          useNativeDriver: true,
        }).start();
      });
    };
    const pageTurnTranslateX = pageTurnProgress.interpolate({
      inputRange: [-1, 0, 1],
      outputRange: [-Dimensions.get("window").width, 0, Dimensions.get("window").width],
    });
    const pageTurnRotateY = pageTurnProgress.interpolate({
      inputRange: [-1, 0, 1],
      outputRange: ["-8deg", "0deg", "8deg"],
    });
    const voiceLabel = (voiceId: number) => getGeminiVoiceName(voiceId);
    const nextAvailableVoice = (currentId: number, reserved: number[]) => {
      let nextId = currentId;
      for (let attempt = 0; attempt < 29; attempt += 1) {
        nextId = nextId >= 31 ? 3 : nextId + 1;
        if (!reserved.includes(nextId)) return nextId;
      }
      return currentId;
    };
    const configureGeminiTts = (afterSave?: () => void) => {
      geminiKeyAfterSaveRef.current = afterSave || null;
      setGeminiKeyDraft("");
      setGeminiKeyModalVisible(true);
    };
    const saveGeminiTtsKey = async () => {
      const key = geminiKeyDraft.trim();
      if (!key || geminiKeySaving) return;
      setGeminiKeySaving(true);
      try {
        await SecureStore.setItemAsync(
          GEMINI_TTS_API_KEY_STORAGE_KEY,
          key,
          { keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY },
        );
        setGeminiTtsConfigured(true);
        setGeminiKeyModalVisible(false);
        setGeminiKeyDraft("");
        setTtsMessage("Gemini API Key 已安全保存，可以开始在线多角色朗读");
        const afterSave = geminiKeyAfterSaveRef.current;
        geminiKeyAfterSaveRef.current = null;
        afterSave?.();
      } catch {
        Alert.alert("Gemini 设置", "无法安全保存 API Key，请稍后重试。");
      } finally {
        setGeminiKeySaving(false);
      }
    };
    const scheduleTtsSleepTimer = () => {
      Alert.alert("定时关闭", "选择停止听书的时间", [
        { text: "15 分钟", onPress: () => { if (ttsSleepTimerRef.current) clearTimeout(ttsSleepTimerRef.current); ttsSleepTimerRef.current = setTimeout(() => { void stopGeminiTts(); }, 15 * 60 * 1000); } },
        { text: "30 分钟", onPress: () => { if (ttsSleepTimerRef.current) clearTimeout(ttsSleepTimerRef.current); ttsSleepTimerRef.current = setTimeout(() => { void stopGeminiTts(); }, 30 * 60 * 1000); } },
        { text: "60 分钟", onPress: () => { if (ttsSleepTimerRef.current) clearTimeout(ttsSleepTimerRef.current); ttsSleepTimerRef.current = setTimeout(() => { void stopGeminiTts(); }, 60 * 60 * 1000); } },
        { text: "取消定时", style: "cancel", onPress: () => { if (ttsSleepTimerRef.current) clearTimeout(ttsSleepTimerRef.current); ttsSleepTimerRef.current = null; } },
      ]);
    };
    const startGeminiTts = async () => {
      ttsAutoAdvanceReadyRef.current = false;
      const generationId = ++ttsGenerationIdRef.current;
      ttsRequestControllerRef.current?.abort();
      const requestController = new AbortController();
      ttsRequestControllerRef.current = requestController;
      const controller = getAudioPlaybackController();
      controller.clearQueue();
      ttsBookIdRef.current = currentBook.id;
      ttsChapterIndexRef.current = activeChapterIndex;
      setTtsPanelOpen(true);
      setTtsGenerating(true);
      setTtsProgress(0);
      setTtsMessage("正在连接 Gemini 在线语音…");
      try {
        const apiKey = await SecureStore.getItemAsync(GEMINI_TTS_API_KEY_STORAGE_KEY);
        if (generationId !== ttsGenerationIdRef.current) return;
        if (!apiKey) {
          setTtsGenerating(false);
          setTtsMessage("请先连接 Gemini 在线语音");
          configureGeminiTts(() => { void startGeminiTts(); });
          return;
        }
        const privacyAcknowledged = await AsyncStorage.getItem(GEMINI_TTS_PRIVACY_ACK_KEY);
        if (privacyAcknowledged !== "1") {
          setTtsGenerating(false);
          setTtsMessage("需要先确认在线语音的数据使用说明");
          Alert.alert(
            "Gemini 在线听书说明",
            "朗读时，本章正文和角色台词会发送给 Google Gemini 生成音频。Google 的免费层可能会使用提交内容改进产品。继续即表示你了解并同意；本 App 不会自动切换模型或重试付费接口，遇到 429 会停止后续生成；若你的 Google 项目已启用计费，Google 仍可能按其规则收费，请使用未启用付费结算的免费层密钥。",
            [
              { text: "暂不使用", style: "cancel" },
              { text: "同意并继续", onPress: () => { void AsyncStorage.setItem(GEMINI_TTS_PRIVACY_ACK_KEY, "1").then(() => startGeminiTts()); } },
            ],
          );
          return;
        }

        const storageKey = `${TTS_SPEAKER_MAP_STORAGE_KEY}:${currentBook.id}`;
        const savedMap = await AsyncStorage.getItem(storageKey);
        let existingMap: Record<string, number> = {};
        if (savedMap) {
          try {
            const parsed = JSON.parse(savedMap);
            if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) existingMap = parsed;
          } catch {
            existingMap = {};
          }
        }
        const speakerMap = buildSpeakerVoiceMap(activeReadingText, existingMap, ttsDefaultVoiceId);
        await AsyncStorage.setItem(storageKey, JSON.stringify(speakerMap));
        if (generationId !== ttsGenerationIdRef.current) return;
        setTtsSpeakerMap(speakerMap);

        const segments = splitTextForMultiVoice(activeReadingText, speakerMap, ttsDefaultVoiceId);
        if (segments.length === 0) throw new Error("当前章节没有可朗读的正文。");
        const batches = groupGeminiTtsParts(segments.map((segment) => ({
          text: segment.text,
          speakerId: segment.speakerId,
          style: segment.kind === "narration"
            ? "Natural, clear Mandarin Chinese audiobook narration."
            : "Natural, expressive Mandarin Chinese character dialogue.",
        })));
        if (batches.length === 0) throw new Error("当前章节没有可朗读的正文。");
        let terminalTtsError: Error | null = null;
        const generateBatch = async (batch: typeof batches[number]) => {
          const voiceIds = [...new Set(batch.map((part) => part.speakerId))];
          const voices = voiceIds.map((speakerId) => ({ speakerId, voice: getGeminiVoiceName(speakerId) }));
          try {
            return await synthesizeGeminiTtsBatch(batch, voices, apiKey, requestController.signal);
          } catch (error) {
            if (error instanceof GeminiTtsRateLimitError) {
              // Stop sibling requests immediately; do not wait for the other batch
              // before preventing any further Gemini requests in this chapter.
              terminalTtsError = error;
              requestController.abort();
            }
            throw error;
          }
        };

        setTtsMessage(`Gemini 正在生成语音 · ${batches.length} 段`);
        const initialCount = Math.min(1, batches.length);
        const initialTracks = [];
        // Start generating the next segment while the first segment is being synthesized.
        // Keep at most two requests in flight to avoid aggressively hitting free-tier limits.
        const firstBatchPromise = generateBatch(batches[0]);
        const secondBatchPromise = batches.length > 1
          ? generateBatch(batches[1]).then(
              (uri) => ({ uri }),
              (error) => ({ error }),
            )
          : null;
        if (generationId !== ttsGenerationIdRef.current) return;
        const firstUri = await firstBatchPromise;
        if (generationId !== ttsGenerationIdRef.current) return;
        initialTracks.push({
          uri: firstUri,
          bookTitle: currentBook.title,
          chapterTitle: activeChapter.title,
          segmentIndex: 0,
        });
        setTtsProgress(Math.round((1 / batches.length) * 100));
        await controller.start(initialTracks);
        if (generationId !== ttsGenerationIdRef.current) return;
        controller.setSpeed(ttsSpeed);
        setTtsMessage(`已识别 ${Object.keys(speakerMap).length} 位角色，正在并行准备后续语音`);

        let nextOffset = initialCount;
        if (secondBatchPromise) {
          const secondResult = await secondBatchPromise;
          if ("error" in secondResult) throw secondResult.error;
          if (generationId !== ttsGenerationIdRef.current) return;
          controller.append([{
            uri: secondResult.uri,
            bookTitle: currentBook.title,
            chapterTitle: activeChapter.title,
            segmentIndex: 1,
          }]);
          setTtsProgress(Math.round((2 / batches.length) * 100));
          nextOffset = 2;
        }

        for (let offset = nextOffset; offset < batches.length; offset += 2) {
          if (generationId !== ttsGenerationIdRef.current) return;
          const indices = [offset, offset + 1].filter((index) => index < batches.length);
          const uris = await Promise.all(indices.map((index) => generateBatch(batches[index])));
          if (generationId !== ttsGenerationIdRef.current) return;
          controller.append(uris.map((uri, position) => ({
            uri,
            bookTitle: currentBook.title,
            chapterTitle: activeChapter.title,
            segmentIndex: indices[position],
          })));
          setTtsProgress(Math.round(((offset + indices.length) / batches.length) * 100));
        }
        if (generationId === ttsGenerationIdRef.current) {
          ttsAutoAdvanceReadyRef.current = true;
          controller.finishQueue();
          setTtsGenerating(false);
          setTtsMessage(`本章在线语音已准备完成 · ${Object.keys(speakerMap).length} 位角色`);
        }
      } catch (error) {
        if (generationId !== ttsGenerationIdRef.current) return;
        requestController.abort();
        ttsAutoAdvanceReadyRef.current = false;
        controller.finishQueue();
        setTtsGenerating(false);
        const reportedError = terminalTtsError || error;
        const message = reportedError instanceof Error ? reportedError.message : "Gemini 在线语音生成失败。";
        setTtsMessage(message);
        Alert.alert("Gemini 在线听书", message);
      } finally {
        if (ttsRequestControllerRef.current === requestController) ttsRequestControllerRef.current = null;
      }
    };
    ttsStartRef.current = startGeminiTts;
    const toggleGeminiTts = async () => {
      const controller = getAudioPlaybackController();
      const playback = controller.getState();
      const sameChapter =
        ttsBookIdRef.current === currentBook.id &&
        ttsChapterIndexRef.current === activeChapterIndex &&
        playback.trackCount > 0;
      if (sameChapter) {
        if (playback.playing) {
          await controller.pause();
        } else if (playback.currentIndex >= playback.trackCount - 1 && !ttsGenerating) {
          await startGeminiTts();
        } else {
          await controller.resume();
        }
        return;
      }
      if (ttsGenerating) return;
      await startGeminiTts();
    };
    const stopGeminiTts = () => {
      ttsAutoResumeRef.current = false;
      ttsAutoResumeChapterRef.current = null;
      ttsAutoAdvanceReadyRef.current = false;
      if (ttsSleepTimerRef.current) clearTimeout(ttsSleepTimerRef.current);
      ttsSleepTimerRef.current = null;
      ttsGenerationIdRef.current += 1;
      ttsRequestControllerRef.current?.abort();
      ttsRequestControllerRef.current = null;
      setTtsGenerating(false);
      getAudioPlaybackController().clearQueue();
      ttsBookIdRef.current = null;
      ttsChapterIndexRef.current = null;
      setTtsMessage("已停止听书");
    };
    const cycleRoleVoice = async (name: string) => {
      const currentId = ttsSpeakerMap[name] ?? 4;
      const reserved = [ttsDefaultVoiceId, ...Object.entries(ttsSpeakerMap)
        .filter(([otherName]) => otherName !== name)
        .map(([, voiceId]) => voiceId)];
      const nextId = nextAvailableVoice(currentId, reserved);
      const updated = { ...ttsSpeakerMap, [name]: nextId };
      setTtsSpeakerMap(updated);
      await AsyncStorage.setItem(`${TTS_SPEAKER_MAP_STORAGE_KEY}:${currentBook.id}`, JSON.stringify(updated));
      setTtsMessage(`${name} 已切换为${voiceLabel(nextId)}；点击“重新生成本章”后生效`);
    };
    const cycleDefaultVoice = async () => {
      const nextId = nextAvailableVoice(ttsDefaultVoiceId, Object.values(ttsSpeakerMap));
      setTtsDefaultVoiceId(nextId);
      await AsyncStorage.setItem(TTS_DEFAULT_VOICE_STORAGE_KEY, String(nextId));
      setTtsMessage(`旁白音色已切换为${voiceLabel(nextId)}；点击“重新生成本章”后生效`);
    };
    const previewTtsVoice = async (name: string, voiceId: number) => {
      let previewController: AbortController | null = null;
      try {
        const apiKey = await SecureStore.getItemAsync(GEMINI_TTS_API_KEY_STORAGE_KEY);
        if (!apiKey) {
          configureGeminiTts(() => { void previewTtsVoice(name, voiceId); });
          return;
        }
        const previewId = ++ttsGenerationIdRef.current;
        ttsRequestControllerRef.current?.abort();
        const requestController = new AbortController();
        previewController = requestController;
        ttsRequestControllerRef.current = requestController;
        setTtsGenerating(false);
        ttsBookIdRef.current = null;
        ttsChapterIndexRef.current = null;
        const controller = getAudioPlaybackController();
        controller.clearQueue();
        const uri = await synthesizeGeminiTtsBatch(
          [{ text: `你好，我是${name}。`, speakerId: voiceId, style: "Warm, natural Mandarin Chinese voice sample." }],
          [{ speakerId: voiceId, voice: getGeminiVoiceName(voiceId) }],
          apiKey,
          requestController.signal,
        );
        if (previewId !== ttsGenerationIdRef.current) return;
        await controller.start([{
          uri,
          bookTitle: currentBook.title,
          chapterTitle: `${name} · 音色试听`,
          segmentIndex: 0,
        }]);
        if (previewId !== ttsGenerationIdRef.current) return;
        controller.finishQueue();
        controller.setSpeed(ttsSpeed);
        setTtsMessage(`正在试听${name} · ${voiceLabel(voiceId)}`);
      } catch (error) {
        Alert.alert("Gemini 音色试听", error instanceof Error ? error.message : "试听失败。");
      } finally {
        if (ttsRequestControllerRef.current === previewController) ttsRequestControllerRef.current = null;
      }
    };
    const restartGeminiTts = async () => {
      if (ttsGenerating) return;
      await startGeminiTts();
    };
    return (
      <SafeAreaView style={[styles.safe, { backgroundColor: readerBackground }]}>
        <StatusBar barStyle={readerTheme === "night" ? "light-content" : "dark-content"} />
        <Modal
          visible={showSourcePicker}
          animationType="slide"
          presentationStyle="fullScreen"
          onRequestClose={() => { if (!switchingSourceId) setShowSourcePicker(false); }}
        >
          <SafeAreaView style={{ flex: 1, backgroundColor: readerTheme === "night" ? "#171A16" : "#F8F7F3" }}>
            <View style={{ minHeight: 58, paddingHorizontal: 18, flexDirection: "row", alignItems: "center", justifyContent: "space-between", borderBottomWidth: 1, borderBottomColor: readerTheme === "night" ? "#343A32" : "#E7E6DF" }}>
              <Pressable disabled={switchingSourceId !== null} onPress={() => setShowSourcePicker(false)}><Text style={{ color: readerTheme === "night" ? "#E8E8E2" : "#45483F", fontSize: 16 }}>‹ 返回阅读</Text></Pressable>
              <Text style={{ color: readerTheme === "night" ? "#F0F0EA" : "#252820", fontSize: 17, fontWeight: "700" }}>选择本书来源</Text>
              <Pressable disabled={sourcePickerLoading || switchingSourceId !== null} onPress={() => void scanCurrentBookSource(currentBook)}><Text style={{ color: "#718365", fontSize: 15, fontWeight: "700" }}>重新扫描</Text></Pressable>
            </View>
            <View style={{ paddingHorizontal: 18, paddingTop: 18, paddingBottom: 12 }}>
              <Text style={{ color: readerTheme === "night" ? "#F0F0EA" : "#252820", fontSize: 20, fontWeight: "700" }}>{currentBook.title}</Text>
              <Text style={{ color: readerTheme === "night" ? "#A9ADA4" : "#77796F", fontSize: 13, marginTop: 5 }}>{currentBook.author || "作者未知"}</Text>
              <Text style={{ color: readerTheme === "night" ? "#A9ADA4" : "#77796F", fontSize: 13, marginTop: 12 }}>{currentBook.onlineSourceName ? `当前来源：${currentBook.onlineSourceName}` : "当前尚未绑定在线来源"}</Text>
            </View>
            <View style={{ paddingHorizontal: 18, paddingBottom: 10 }}>
              <Text style={{ color: readerTheme === "night" ? "#A9ADA4" : "#77796F", fontSize: 13 }}>{sourcePickerMessage}</Text>
              {sourcePickerLoading && <View style={{ flexDirection: "row", alignItems: "center", gap: 9, marginTop: 12 }}><ActivityIndicator color="#718365" /><Text style={{ color: readerTheme === "night" ? "#D5D8D0" : "#65685F", fontSize: 13 }}>正在扫描已启用书源…</Text></View>}
            </View>
            <ScrollView contentContainerStyle={{ paddingHorizontal: 18, paddingBottom: 28 }}>
              {sourcePickerOptions.map((option) => {
                const active = option.summary.sourceId === currentBook.onlineSourceId;
                const switching = switchingSourceId === option.summary.sourceId;
                return (
                  <Pressable
                    key={option.summary.sourceId}
                    disabled={switchingSourceId !== null}
                    onPress={() => void chooseCurrentBookSource(currentBook, option)}
                    style={{ padding: 15, marginTop: 10, borderRadius: 14, backgroundColor: readerTheme === "night" ? "#272D25" : "#FFFFFF", borderWidth: active ? 1.5 : 1, borderColor: active ? "#829477" : (readerTheme === "night" ? "#3B4338" : "#E7E6DF") }}
                  >
                    <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between" }}>
                      <Text numberOfLines={1} style={{ flex: 1, color: readerTheme === "night" ? "#F0F0EA" : "#252820", fontSize: 15, fontWeight: "700" }}>{option.sourceName}</Text>
                      {active ? <Text style={{ color: "#829477", fontSize: 12, fontWeight: "700" }}>当前使用</Text> : switching ? <ActivityIndicator color="#718365" /> : <Text style={{ color: "#829477", fontSize: 13, fontWeight: "700" }}>选择此源 ›</Text>}
                    </View>
                    <Text numberOfLines={1} style={{ color: readerTheme === "night" ? "#C1C5BB" : "#55584F", fontSize: 13, marginTop: 7 }}>{option.summary.title}{option.summary.author ? ` · ${option.summary.author}` : ""}</Text>
                    <Text style={{ color: readerTheme === "night" ? "#92988D" : "#8A8D83", fontSize: 12, marginTop: 6 }}>搜索耗时 {option.latencyMs} ms{option.summary.latestChapter ? ` · 最新章节：${option.summary.latestChapter}` : ""}</Text>
                  </Pressable>
                );
              })}
              {!sourcePickerLoading && sourcePickerOptions.length === 0 && <View style={{ paddingVertical: 38, alignItems: "center" }}><Text style={{ color: readerTheme === "night" ? "#A9ADA4" : "#77796F", fontSize: 14 }}>暂无匹配来源</Text></View>}
              {switchingSourceId !== null && <Text style={{ color: readerTheme === "night" ? "#A9ADA4" : "#77796F", fontSize: 13, textAlign: "center", marginTop: 18 }}>正在切换来源并对齐阅读章节，请稍候…</Text>}
            </ScrollView>
          </SafeAreaView>
        </Modal>
        {readerChromeVisible && <View style={styles.readerHeader}>
          <Pressable onPress={closeReader}><Text style={styles.backText}>‹ 返回</Text></Pressable>
          <Pressable disabled={sourcePickerLoading || switchingSourceId !== null} onPress={() => void scanCurrentBookSource(currentBook)}><Text style={[styles.headerAction, (sourcePickerLoading || switchingSourceId !== null) && styles.disabledText]}>换源</Text></Pressable>
          <Pressable onPress={() => { setShowCatalog((value) => !value); setShowReaderSettings(false); }}>
            <Text style={styles.headerAction}>{showCatalog ? "返回正文" : "目录"}</Text>
          </Pressable>
        </View>}
        {showCatalog ? (
          <ScrollView contentContainerStyle={styles.catalogContent}>
            <Text style={[styles.catalogHeading, readerTheme === "night" && styles.nightText]}>章节目录</Text>
            <Text style={[styles.catalogSub, readerTheme === "night" && styles.nightMuted]}>{currentBook.title} · 共 {activeChapterCount} 章</Text>
            {onlineReading && <View style={{ flexDirection: "row", gap: 8, marginBottom: 12 }}><Pressable style={[styles.themeButton, chapterSortOrder === "asc" && styles.modeButtonActive]} onPress={() => setChapterSortOrder("asc")}><Text style={styles.fontButtonText}>正序</Text></Pressable><Pressable style={[styles.themeButton, chapterSortOrder === "desc" && styles.modeButtonActive]} onPress={() => setChapterSortOrder("desc")}><Text style={styles.fontButtonText}>倒序</Text></Pressable></View>}
            {[...(loadedChapters.length ? loadedChapters : currentBook.onlineChapters || [])].sort((a, b) => chapterSortOrder === "asc" ? a.index - b.index : b.index - a.index).map((chapter, index) => (
               <Pressable key={chapter.id} onPress={() => void openOnlineChapter(chapter)} style={[styles.chapterRow, readerTheme === "night" && styles.nightCard, chapter.index === activeChapterIndex && styles.chapterRowActive]}>
                 <Text style={[styles.chapterRowTitle, readerTheme === "night" && styles.nightText]}>{chapter.title}</Text>
                 <Text style={styles.chapterRowMeta}>{index === activeChapterIndex ? "正在阅读" : "在线章节"}</Text>
               </Pressable>
             ))}
          </ScrollView>
        ) : (
          <Animated.View
            style={[
              { flex: 1 },
              readerMode === "cover" && { transform: [{ translateX: pageTurnTranslateX }] },
              readerMode === "simulation" && {
                transform: [{ perspective: 1200 }, { translateX: pageTurnTranslateX }, { rotateY: pageTurnRotateY }],
              },
            ]}
          >
          <ScrollView
            ref={readerScrollRef}
            scrollEnabled={readerMode === "vertical-scroll"}
            onTouchStart={(event) => {
              const { pageX, pageY } = event.nativeEvent;
              readerTapStartRef.current = { x: pageX, y: pageY, time: Date.now() };
            }}
            onTouchEnd={(event) => {
              const start = readerTapStartRef.current;
              readerTapStartRef.current = null;
              if (!start) return;
              const { pageX, pageY } = event.nativeEvent;
              const elapsed = Date.now() - start.time;
              const deltaX = pageX - start.x;
              const deltaY = pageY - start.y;
              const moved = Math.abs(deltaX) + Math.abs(deltaY);
              const screenWidth = Dimensions.get("window").width;
              const centerTap = pageX > screenWidth * 0.28 && pageX < screenWidth * 0.72;
              if (readerMode !== "vertical-scroll" && elapsed < 900 && Math.abs(deltaX) >= 55 && Math.abs(deltaX) > Math.abs(deltaY) * 1.25) {
                const nextOffset = deltaX < 0
                  ? Math.min(readerMaxScrollOffset, readerScrollOffset + readerViewportHeight * 0.88)
                  : Math.max(0, readerScrollOffset - readerViewportHeight * 0.88);
                turnReaderPage(nextOffset, deltaX < 0 ? -1 : 1);
                return;
              }
              if (elapsed >= 280 || moved >= 14) return;
              if (centerTap) {
                setReaderChromeVisible((visible) => !visible);
                setShowReaderSettings((visible) => !visible);
                return;
              }
              if (readerMode !== "vertical-scroll") {
                const nextOffset = pageX < screenWidth * 0.28
                  ? Math.max(0, readerScrollOffset - readerViewportHeight * 0.88)
                  : pageX > screenWidth * 0.72
                    ? Math.min(readerMaxScrollOffset, readerScrollOffset + readerViewportHeight * 0.88)
                    : readerScrollOffset;
                if (nextOffset !== readerScrollOffset) turnReaderPage(nextOffset, pageX > screenWidth * 0.72 ? -1 : 1);
              }
            }}
            contentContainerStyle={[styles.readerContent, { paddingHorizontal: readerHorizontalPadding }]}
            scrollEventThrottle={250}
            onLayout={(event) => setReaderViewportHeight(event.nativeEvent.layout.height)}
            onContentSizeChange={(_width, height) => setReaderContentHeight(height)}
            onScroll={(event) => {
              if (restoreReaderPositionRef.current || loadingOnlineChapter || readingParagraphs.length === 0) return;
              const { contentOffset, contentSize, layoutMeasurement } = event.nativeEvent;
              const nextIndex = getReadingParagraphIndex(contentOffset.y, Math.max(0, contentSize.height - layoutMeasurement.height), readingParagraphs.length);
              if (nextIndex === readerParagraphIndex) return;
              setReaderParagraphIndex(nextIndex);
              const fraction = readingParagraphs.length > 1 ? nextIndex / (readingParagraphs.length - 1) : 0;
              const percent = Math.min(100, Math.round(((activeChapterIndex + fraction) / Math.max(1, activeChapterCount)) * 100));
              recordReading(currentBook, activeChapter.title, activeChapterIndex, percent);
              setBooks((current) => current.map((book) => book.id !== currentBook.id ? book : ({
                ...book,
                readerParagraphIndex: nextIndex,
                chapterIndex: activeChapterIndex,
                onlineChapterId: onlineReading ? (loadedChapters[activeChapterIndex] || currentBook.onlineChapters?.[activeChapterIndex])?.id : book.onlineChapterId,
                lastChapter: activeChapter.title,
                progress: percent,
              })));
            }}
          >
            <Text style={styles.chapterLabel}>{activeChapter.title}</Text>
            <Text style={[styles.readerTitle, readerTheme === "night" && styles.nightText]}>{currentBook.title}</Text>
            {loadingOnlineChapter ? <ActivityIndicator size="large" color="#65745D" /> : readingParagraphs.map((paragraph, index) => (
              <Text key={index} style={[styles.readerParagraph, { fontSize: readerFontSize, lineHeight: Math.round(readerFontSize * readerLineSpacing), color: readerTextColor, marginBottom: readerParagraphSpacing }]}>{paragraph}</Text>
            ))}
            <View style={styles.readerFooter}>
              <Text style={[styles.muted, readerTheme === "night" && styles.nightMuted]}>第 {activeChapterIndex + 1} / {activeChapterCount} 章</Text>
              <Text style={[styles.muted, readerTheme === "night" && styles.nightMuted]}>已读 {currentBook.progress}%</Text>
            </View>
          </ScrollView>
          </Animated.View>
        )}
        {showReaderSettings && !showCatalog && (
          <View style={[styles.readerSettings, readerTheme === "night" && styles.nightCard]}>
            <View style={styles.readerSettingRow}>
              <Text style={[styles.settingsLabel, readerTheme === "night" && styles.nightText]}>翻页方式</Text>
              {([{ id: "left-right", label: "左右滑动" }, { id: "vertical-scroll", label: "上下滚动" }, { id: "simulation", label: "仿真翻页" }, { id: "cover", label: "覆盖翻页" }, { id: "none", label: "无动画翻页" }] as const).map((option) => (
                <Pressable key={option.id} style={[styles.themeButton, readerMode === option.id && styles.modeButtonActive]} onPress={() => setReaderMode(option.id)}><Text style={styles.fontButtonText}>{option.label}</Text></Pressable>
              ))}
            </View>
            <View style={styles.readerSettingRow}>
              <Text style={[styles.settingsLabel, readerTheme === "night" && styles.nightText]}>字体大小</Text>
              <Pressable style={styles.fontButton} onPress={() => setReaderFontSize((size) => Math.max(14, size - 1))}><Text style={styles.fontButtonText}>A−</Text></Pressable>
              <Text style={[styles.fontSizeValue, readerTheme === "night" && styles.nightText]}>{readerFontSize}</Text>
              <Pressable style={styles.fontButton} onPress={() => setReaderFontSize((size) => Math.min(28, size + 1))}><Text style={styles.fontButtonText}>A+</Text></Pressable>
            </View>
            <View style={styles.readerSettingRow}>
              <Text style={[styles.settingsLabel, readerTheme === "night" && styles.nightText]}>行距</Text>
              <Pressable style={styles.fontButton} onPress={() => setReaderLineSpacing((v) => Math.max(1.4, Math.round((v - 0.1) * 10) / 10))}><Text style={styles.fontButtonText}>−</Text></Pressable>
              <Text style={[styles.fontSizeValue, readerTheme === "night" && styles.nightText]}>{readerLineSpacing.toFixed(1)}</Text>
              <Pressable style={styles.fontButton} onPress={() => setReaderLineSpacing((v) => Math.min(2.4, Math.round((v + 0.1) * 10) / 10))}><Text style={styles.fontButtonText}>＋</Text></Pressable>
              <Text style={[styles.settingsLabel, readerTheme === "night" && styles.nightText]}>段间距</Text>
              <Pressable style={styles.fontButton} onPress={() => setReaderParagraphSpacing((v) => Math.max(8, v - 2))}><Text style={styles.fontButtonText}>−</Text></Pressable>
              <Text style={[styles.fontSizeValue, readerTheme === "night" && styles.nightText]}>{readerParagraphSpacing}</Text>
              <Pressable style={styles.fontButton} onPress={() => setReaderParagraphSpacing((v) => Math.min(32, v + 2))}><Text style={styles.fontButtonText}>＋</Text></Pressable>
            </View>
            <View style={styles.readerSettingRow}>
              <Text style={[styles.settingsLabel, readerTheme === "night" && styles.nightText]}>左右留白</Text>
              <Pressable style={styles.fontButton} onPress={() => setReaderHorizontalPadding((v) => Math.max(16, v - 2))}><Text style={styles.fontButtonText}>−</Text></Pressable>
              <Text style={[styles.fontSizeValue, readerTheme === "night" && styles.nightText]}>{readerHorizontalPadding}</Text>
              <Pressable style={styles.fontButton} onPress={() => setReaderHorizontalPadding((v) => Math.min(40, v + 2))}><Text style={styles.fontButtonText}>＋</Text></Pressable>
            </View>
            <View style={styles.readerSettingRow}>
              <Text style={[styles.settingsLabel, readerTheme === "night" && styles.nightText]}>背景</Text>
              {([{ id: "paper", label: "纸白" }, { id: "green", label: "护眼绿" }, { id: "gray", label: "浅灰" }, { id: "night", label: "夜间" }] as const).map((option) => (
                <Pressable key={option.id} style={[styles.themeButton, readerTheme === option.id && styles.modeButtonActive]} onPress={() => setReaderTheme(option.id)}><Text style={styles.fontButtonText}>{option.label}</Text></Pressable>
              ))}
            </View>
          </View>
        )}

        {readerChromeVisible && <View style={[styles.readerBottomBar, readerTheme === "night" && styles.nightCard]}>
          <View style={{ position: "absolute", top: 0, left: 0, right: 0, height: 2, backgroundColor: readerTheme === "night" ? "#3A4038" : "#EEECE5" }}>
            <View style={{ height: 2, width: `${readingProgressPercent}%`, backgroundColor: "#7D8B70" }} />
          </View>
          <Pressable disabled={activeChapterIndex === 0 || showCatalog || loadingOnlineChapter} onPress={() => changeChapter(-1)} style={styles.chapterNavButton}>
            <Text style={[styles.chapterNavText, (activeChapterIndex === 0 || showCatalog || loadingOnlineChapter) && styles.disabledText]}>上一章</Text>
          </Pressable>
          <Pressable disabled={activeChapterIndex === activeChapterCount - 1 || showCatalog || loadingOnlineChapter} onPress={() => changeChapter(1)} style={styles.chapterNavButton}>
            <Text style={[styles.chapterNavText, (activeChapterIndex === activeChapterCount - 1 || showCatalog || loadingOnlineChapter) && styles.disabledText]}>下一章</Text>
          </Pressable>
        </View>}
        {!showCatalog && (
          <Animated.View pointerEvents="box-none" {...ttsFloatingPanResponder.panHandlers} style={[{ position: "absolute", right: 16, bottom: 86, width: 286, alignItems: ttsFloatingSide === "left" ? "flex-start" : "flex-end", zIndex: 30 }, { transform: ttsFloatingPosition.getTranslateTransform() }]}>
            {ttsPanelOpen && (
              <View style={{
                width: 286,
                maxHeight: 390,
                marginBottom: 12,
                padding: 14,
                borderRadius: 18,
                backgroundColor: readerTheme === "night" ? "#2B3029" : "#FFFFFF",
                borderWidth: 1,
                borderColor: readerTheme === "night" ? "#424A3F" : "#E7E6DF",
                shadowColor: "#000",
                shadowOpacity: 0.16,
                shadowRadius: 14,
                shadowOffset: { width: 0, height: 5 },
                elevation: 8,
              }}>
                <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", marginBottom: 8 }}>
                  <Pressable onPress={() => setTtsFullScreenOpen(true)}><Text style={{ color: readerTheme === "night" ? "#F0F0E8" : "#30362D", fontSize: 15, fontWeight: "800" }}>Gemini 在线多角色听书　›</Text></Pressable>
                  <Pressable onPress={() => setTtsPanelOpen(false)}><Text style={{ color: readerTheme === "night" ? "#C6CBBF" : "#68705F", fontSize: 20 }}>×</Text></Pressable>
                </View>
                <Text numberOfLines={2} style={{ color: readerTheme === "night" ? "#C2C9BB" : "#73796D", fontSize: 11, lineHeight: 16, marginBottom: 8 }}>
                  {ttsMessage || (ttsPlaybackState.playing ? "正在朗读" : "点击悬浮球进入全屏听书")}
                </Text>
                {ttsGenerating && (
                  <View style={{ height: 4, backgroundColor: readerTheme === "night" ? "#454D41" : "#E9ECE5", borderRadius: 4, overflow: "hidden", marginBottom: 10 }}>
                    <View style={{ height: 4, width: `${Math.max(2, ttsProgress)}%`, backgroundColor: "#829575" }} />
                  </View>
                )}
                <View style={{ flexDirection: "row", justifyContent: "space-between", gap: 6, marginBottom: 12 }}>
                  <Pressable onPress={() => void getAudioPlaybackController().previous()} style={{ flex: 1, paddingVertical: 8, borderRadius: 10, backgroundColor: readerTheme === "night" ? "#3A4237" : "#F0F2EC", alignItems: "center" }}>
                    <Text style={{ color: readerTheme === "night" ? "#E5E9DE" : "#4B5545", fontSize: 11 }}>上一段</Text>
                  </Pressable>
                  <Pressable onPress={() => void toggleGeminiTts()} style={{ flex: 1, paddingVertical: 8, borderRadius: 10, backgroundColor: "#65745D", alignItems: "center" }}>
                    <Text style={{ color: "#FFFFFF", fontSize: 11, fontWeight: "700" }}>{ttsPlaybackState.playing ? "暂停" : "继续"}</Text>
                  </Pressable>
                  <Pressable onPress={() => void getAudioPlaybackController().next()} style={{ flex: 1, paddingVertical: 8, borderRadius: 10, backgroundColor: readerTheme === "night" ? "#3A4237" : "#F0F2EC", alignItems: "center" }}>
                    <Text style={{ color: readerTheme === "night" ? "#E5E9DE" : "#4B5545", fontSize: 11 }}>下一段</Text>
                  </Pressable>
                </View>
                <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", marginBottom: 7 }}>
                  <Text style={{ color: readerTheme === "night" ? "#D7DDCF" : "#4E5648", fontSize: 12, fontWeight: "700" }}>语速</Text>
                  <View style={{ flexDirection: "row", gap: 4 }}>
                    {[0.8, 1, 1.2, 1.5, 1.8, 2].map((speed) => (
                      <Pressable key={speed} onPress={() => { setTtsSpeed(speed); getAudioPlaybackController().setSpeed(speed); }} style={{ paddingHorizontal: 7, paddingVertical: 5, borderRadius: 7, backgroundColor: ttsSpeed === speed ? "#65745D" : (readerTheme === "night" ? "#3A4237" : "#F0F2EC") }}>
                        <Text style={{ fontSize: 10, color: ttsSpeed === speed ? "#FFFFFF" : (readerTheme === "night" ? "#E5E9DE" : "#4B5545") }}>{speed}×</Text>
                      </Pressable>
                    ))}
                  </View>
                </View>
                <ScrollView style={{ maxHeight: 150 }} nestedScrollEnabled>
                  <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", paddingVertical: 7, borderTopWidth: 1, borderTopColor: readerTheme === "night" ? "#41483C" : "#ECEDE7" }}>
                    <View>
                      <Text style={{ color: readerTheme === "night" ? "#E5E9DE" : "#424A3C", fontSize: 12, fontWeight: "700" }}>旁白 · {voiceLabel(ttsDefaultVoiceId)}</Text>
                      <Text style={{ color: readerTheme === "night" ? "#AEB7A6" : "#899080", fontSize: 10 }}>未识别角色时使用</Text>
                    </View>
                    <View style={{ flexDirection: "row", gap: 8 }}>
                      <Pressable onPress={() => void previewTtsVoice("旁白", ttsDefaultVoiceId)}><Text style={{ color: "#829575", fontSize: 11 }}>试听</Text></Pressable>
                      <Pressable onPress={() => void cycleDefaultVoice()}><Text style={{ color: "#829575", fontSize: 11 }}>切换</Text></Pressable>
                    </View>
                  </View>
                  {Object.entries(ttsSpeakerMap).map(([name, voiceId]) => (
                    <View key={name} style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", paddingVertical: 7, borderTopWidth: 1, borderTopColor: readerTheme === "night" ? "#41483C" : "#ECEDE7" }}>
                      <View style={{ flex: 1, marginRight: 8 }}>
                        <Text numberOfLines={1} style={{ color: readerTheme === "night" ? "#E5E9DE" : "#424A3C", fontSize: 12, fontWeight: "700" }}>{name} · {voiceLabel(voiceId)}</Text>
                        <Text style={{ color: readerTheme === "night" ? "#AEB7A6" : "#899080", fontSize: 10 }}>本书固定角色音色</Text>
                      </View>
                      <View style={{ flexDirection: "row", gap: 8 }}>
                        <Pressable onPress={() => void previewTtsVoice(name, voiceId)}><Text style={{ color: "#829575", fontSize: 11 }}>试听</Text></Pressable>
                        <Pressable onPress={() => void cycleRoleVoice(name)}><Text style={{ color: "#829575", fontSize: 11 }}>切换</Text></Pressable>
                      </View>
                    </View>
                  ))}
                </ScrollView>
                <View style={{ flexDirection: "row", justifyContent: "space-between", alignItems: "center", marginTop: 8 }}>
                  <Pressable onPress={() => void restartGeminiTts()}><Text style={{ color: "#829575", fontSize: 11, fontWeight: "700" }}>重新生成本章</Text></Pressable>
                  <Pressable onPress={() => configureGeminiTts()}><Text style={{ color: readerTheme === "night" ? "#C2C9BB" : "#73796D", fontSize: 10 }}>{geminiTtsConfigured ? "API Key 已保存 · 更换密钥" : "连接 Gemini"}</Text></Pressable>
                  <Pressable onPress={stopGeminiTts}><Text style={{ color: "#B56F62", fontSize: 11 }}>停止</Text></Pressable>
                  <Pressable onPress={() => {
                    const enabled = !ttsAutoNextChapter;
                    setTtsAutoNextChapter(enabled);
                    void AsyncStorage.setItem(TTS_AUTO_NEXT_CHAPTER_STORAGE_KEY, enabled ? "1" : "0");
                  }}><Text style={{ color: readerTheme === "night" ? "#C2C9BB" : "#73796D", fontSize: 10 }}>自动下一章：{ttsAutoNextChapter ? "开" : "关"}</Text></Pressable>
                </View>
              </View>
            )}
            <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
              <Pressable onPress={() => setTtsFullScreenOpen(true)} style={{
                width: 56,
                height: 56,
                borderRadius: 28,
                alignItems: "center",
                justifyContent: "center",
                backgroundColor: "#65745D",
                borderWidth: 2,
                borderColor: readerTheme === "night" ? "#A7B49A" : "#FFFFFF",
                shadowColor: "#000",
                shadowOpacity: 0.22,
                shadowRadius: 9,
                shadowOffset: { width: 0, height: 4 },
                elevation: 7,
              }}>
                {ttsGenerating && !ttsPlaybackState.playing
                  ? <ActivityIndicator color="#FFFFFF" />
                  : <Text style={{ color: "#FFFFFF", fontSize: 17, fontWeight: "800" }}>{ttsPlaybackState.playing ? "Ⅱ" : "听"}</Text>}
              </Pressable>
              <Pressable onPress={() => setTtsPanelOpen((open) => !open)} style={{
                width: 34,
                height: 34,
                borderRadius: 17,
                alignItems: "center",
                justifyContent: "center",
                backgroundColor: readerTheme === "night" ? "#3A4237" : "#FFFFFF",
                borderWidth: 1,
                borderColor: readerTheme === "night" ? "#596351" : "#E4E7DE",
                elevation: 4,
              }}>
                <Text style={{ color: readerTheme === "night" ? "#E5E9DE" : "#65745D", fontSize: 16 }}>⚙</Text>
              </Pressable>
            </View>
          </Animated.View>
        )}
        <Modal
          visible={ttsFullScreenOpen}
          animationType="slide"
          presentationStyle="fullScreen"
          onRequestClose={() => setTtsFullScreenOpen(false)}
        >
          <SafeAreaView style={{ flex: 1, backgroundColor: "#171B18" }}>
            <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", paddingHorizontal: 22, paddingVertical: 12 }}>
              <Pressable onPress={() => setTtsFullScreenOpen(false)}><Text style={{ color: "#D7DED2", fontSize: 16 }}>⌄　返回阅读</Text></Pressable>
              <Text style={{ color: "#AEB9A8", fontSize: 12, fontWeight: "700" }}>正在听书</Text>
            </View>
            <ScrollView contentContainerStyle={{ flexGrow: 1, alignItems: "center", paddingHorizontal: 24, paddingTop: 14, paddingBottom: 34 }}>
              {(() => {
                const cover = [currentBook.cachedCoverUri, currentBook.coverUrl, currentBook.onlineSummary?.coverUrl, ...(currentBook.coverCandidates || [])].find((url): url is string => !!url && !failedCoverUrls[url]);
                return cover
                  ? <Image source={{ uri: cover }} style={{ width: 206, height: 282, borderRadius: 16, backgroundColor: "#343B34", marginBottom: 22 }} resizeMode="cover" onError={() => setFailedCoverUrls((current) => ({ ...current, [cover]: true }))} />
                  : <View style={{ width: 206, height: 282, borderRadius: 16, backgroundColor: "#344034", alignItems: "center", justifyContent: "center", padding: 18, marginBottom: 22 }}><Text style={{ color: "#E5EADF", fontSize: 22, fontWeight: "800", textAlign: "center" }}>{currentBook.title}</Text></View>;
              })()}
              <Text numberOfLines={2} style={{ color: "#F1F3ED", fontSize: 21, fontWeight: "800", textAlign: "center" }}>{currentBook.title}</Text>
              <Text style={{ color: "#AEB9A8", fontSize: 13, marginTop: 7 }}>{currentBook.author || "未知作者"}</Text>
              <Text numberOfLines={1} style={{ color: "#D2D9CC", fontSize: 14, marginTop: 25, marginBottom: 18 }}>{activeChapter.title || ttsPlaybackState.chapterTitle || "等待开始播放"}</Text>
              <Pressable
                onPress={(event) => {
                  if (ttsPlaybackState.duration <= 0) return;
                  const width = Math.max(1, Dimensions.get("window").width - 48);
                  void getAudioPlaybackController().seekTo(ttsPlaybackState.duration * Math.max(0, Math.min(1, event.nativeEvent.locationX / width)));
                }}
                style={{ width: "100%", height: 5, borderRadius: 4, backgroundColor: "#465044", overflow: "hidden" }}
              >
                <View style={{ height: 5, width: `${ttsPlaybackState.duration > 0 ? Math.min(100, (ttsPlaybackState.currentTime / ttsPlaybackState.duration) * 100) : 0}%`, backgroundColor: "#A7C18F" }} />
              </Pressable>
              <View style={{ width: "100%", flexDirection: "row", justifyContent: "space-between", marginTop: 9 }}>
                <Text style={{ color: "#9BA796", fontSize: 11 }}>{formatTtsTime(ttsPlaybackState.currentTime)}</Text>
                <Text style={{ color: "#9BA796", fontSize: 11 }}>{formatTtsTime(ttsPlaybackState.duration)}</Text>
              </View>
              {ttsGenerating && <View style={{ width: "100%", marginTop: 12 }}><View style={{ height: 3, backgroundColor: "#3A4438", borderRadius: 3, overflow: "hidden" }}><View style={{ height: 3, width: `${Math.max(2, ttsProgress)}%`, backgroundColor: "#A7C18F" }} /></View><Text style={{ color: "#AEB9A8", fontSize: 11, marginTop: 6 }}>{ttsMessage || "正在生成语音…"}</Text></View>}
              <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", width: "100%", marginTop: 30 }}>
                <Pressable onPress={() => void getAudioPlaybackController().seekTo(Math.max(0, ttsPlaybackState.currentTime - 15))}><Text style={{ color: "#E5EADF", fontSize: 13 }}>↶ 15秒</Text></Pressable>
                <Pressable disabled={activeChapterIndex <= 0} onPress={() => changeChapter(-1)}><Text style={{ color: activeChapterIndex <= 0 ? "#657060" : "#E5EADF", fontSize: 22 }}>|◀</Text></Pressable>
                <Pressable onPress={() => void toggleGeminiTts()} style={{ width: 70, height: 70, borderRadius: 35, backgroundColor: "#A7C18F", alignItems: "center", justifyContent: "center" }}><Text style={{ color: "#1D261B", fontSize: 29, fontWeight: "800" }}>{ttsPlaybackState.playing ? "Ⅱ" : "▶"}</Text></Pressable>
                <Pressable disabled={activeChapterIndex >= activeChapterCount - 1} onPress={() => changeChapter(1)}><Text style={{ color: activeChapterIndex >= activeChapterCount - 1 ? "#657060" : "#E5EADF", fontSize: 22 }}>▶|</Text></Pressable>
                <Pressable onPress={() => void getAudioPlaybackController().seekTo(Math.min(ttsPlaybackState.duration || ttsPlaybackState.currentTime + 15, ttsPlaybackState.currentTime + 15))}><Text style={{ color: "#E5EADF", fontSize: 13 }}>15秒 ↷</Text></Pressable>
              </View>
              <View style={{ width: "100%", flexDirection: "row", justifyContent: "space-between", marginTop: 28, paddingHorizontal: 4 }}>
                <Pressable onPress={() => { setTtsFullScreenOpen(false); setShowCatalog(true); }}><Text style={{ color: "#C9D4C0", fontSize: 13 }}>目录</Text></Pressable>
                <Pressable onPress={scheduleTtsSleepTimer}><Text style={{ color: "#C9D4C0", fontSize: 13 }}>定时</Text></Pressable>
                <Pressable onPress={() => void cycleDefaultVoice()}><Text style={{ color: "#C9D4C0", fontSize: 13 }}>音色 · {voiceLabel(ttsDefaultVoiceId)}</Text></Pressable>
                <Pressable onPress={() => {
                  const speeds = [0.8, 1, 1.2, 1.5, 1.8, 2];
                  const nextSpeed = speeds[(speeds.indexOf(ttsSpeed) + 1) % speeds.length];
                  setTtsSpeed(nextSpeed);
                  getAudioPlaybackController().setSpeed(nextSpeed);
                }}><Text style={{ color: "#C9D4C0", fontSize: 13 }}>语速 · {ttsSpeed}×</Text></Pressable>
              </View>
              <View style={{ width: "100%", borderTopWidth: 1, borderTopColor: "#384137", marginTop: 26, paddingTop: 16 }}>
                <Text style={{ color: "#DCE4D6", fontSize: 13, fontWeight: "700", marginBottom: 12 }}>角色音色</Text>
                <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
                  <Pressable onPress={() => void previewTtsVoice("旁白", ttsDefaultVoiceId)} style={{ paddingHorizontal: 12, paddingVertical: 8, borderRadius: 14, backgroundColor: "#303A30" }}><Text style={{ color: "#D8E0D2", fontSize: 11 }}>旁白 · {voiceLabel(ttsDefaultVoiceId)}</Text></Pressable>
                  {Object.entries(ttsSpeakerMap).slice(0, 8).map(([name, voiceId]) => <Pressable key={name} onPress={() => void previewTtsVoice(name, voiceId)} style={{ paddingHorizontal: 12, paddingVertical: 8, borderRadius: 14, backgroundColor: "#303A30" }}><Text style={{ color: "#D8E0D2", fontSize: 11 }}>{name} · {voiceLabel(voiceId)}</Text></Pressable>)}
                </View>
                <View style={{ flexDirection: "row", justifyContent: "space-between", marginTop: 22 }}>
                  <Pressable onPress={() => { const enabled = !ttsAutoNextChapter; setTtsAutoNextChapter(enabled); void AsyncStorage.setItem(TTS_AUTO_NEXT_CHAPTER_STORAGE_KEY, enabled ? "1" : "0"); }}><Text style={{ color: "#AFC29E", fontSize: 12 }}>自动下一章：{ttsAutoNextChapter ? "开" : "关"}</Text></Pressable>
                  <Pressable onPress={stopGeminiTts}><Text style={{ color: "#D28C7E", fontSize: 12 }}>停止播放</Text></Pressable>
                </View>
                <Text style={{ color: "#899585", fontSize: 10, marginTop: 14, textAlign: "center" }}>{geminiTtsConfigured ? "Gemini API Key 已保存" : "尚未连接 Gemini API Key"}</Text>
              </View>
            </ScrollView>
          </SafeAreaView>
        </Modal>
        <Modal
          visible={geminiKeyModalVisible}
          transparent
          animationType="fade"
          presentationStyle="overFullScreen"
          onShow={() => geminiKeyInputRef.current?.focus()}
          onRequestClose={() => { setGeminiKeyModalVisible(false); geminiKeyAfterSaveRef.current = null; }}
        >
          <KeyboardAvoidingView
            behavior={Platform.OS === "ios" ? "padding" : undefined}
            style={{ flex: 1, justifyContent: "center", paddingHorizontal: 24, backgroundColor: "rgba(0,0,0,0.58)" }}
          >
            <View style={{ backgroundColor: "#F8F7F3", borderRadius: 20, padding: 22, gap: 14 }}>
              <Text style={{ color: "#30362D", fontSize: 19, fontWeight: "800" }}>连接 Gemini 在线听书</Text>
              <Text style={{ color: "#68705F", fontSize: 13, lineHeight: 20 }}>粘贴 Google AI Studio Gemini API Key。密钥只保存在这台 iPhone 的安全钥匙串中，不会写入订阅源或 GitHub。</Text>
              <TextInput
                ref={geminiKeyInputRef}
                value={geminiKeyDraft}
                onChangeText={setGeminiKeyDraft}
                placeholder="粘贴 Gemini API Key"
                placeholderTextColor="#92978C"
                secureTextEntry
                autoCapitalize="none"
                autoCorrect={false}
                spellCheck={false}
                keyboardType="default"
                returnKeyType="done"
                onSubmitEditing={() => void saveGeminiTtsKey()}
                selectTextOnFocus={false}
                style={{ minHeight: 48, borderWidth: 1, borderColor: "#C9D0C2", borderRadius: 12, paddingHorizontal: 13, color: "#30362D", backgroundColor: "#FFFFFF", fontSize: 14 }}
              />
              <View style={{ flexDirection: "row", justifyContent: "flex-end", gap: 10 }}>
                <Pressable onPress={() => { setGeminiKeyModalVisible(false); geminiKeyAfterSaveRef.current = null; }} style={{ paddingHorizontal: 16, paddingVertical: 11 }}>
                  <Text style={{ color: "#68705F", fontWeight: "700" }}>取消</Text>
                </Pressable>
                <Pressable disabled={!geminiKeyDraft.trim() || geminiKeySaving} onPress={() => void saveGeminiTtsKey()} style={{ paddingHorizontal: 18, paddingVertical: 11, borderRadius: 12, backgroundColor: !geminiKeyDraft.trim() || geminiKeySaving ? "#AAB2A2" : "#65745D" }}>
                  <Text style={{ color: "#FFFFFF", fontWeight: "800" }}>{geminiKeySaving ? "保存中…" : "保存并继续"}</Text>
                </Pressable>
              </View>
            </View>
          </KeyboardAvoidingView>
        </Modal>
      </SafeAreaView>
    );
  }

  return (
    <SafeAreaView style={[styles.safe, appIsDark && styles.appDarkBackground]}>
      <StatusBar barStyle={appIsDark ? "light-content" : "dark-content"} />
      <View style={[styles.topBar, appIsDark && styles.darkTopBar]}>
        <View>
          {tab !== "源" && <Text style={[styles.eyebrow, appIsDark && styles.darkEyebrow]}>MY LITTLE LIBRARY</Text>}
          <Text style={[styles.pageTitle, appIsDark && styles.darkPrimaryText]}>{tab}</Text>
        </View>
        {tab === "搜索" ? (
          <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
            <Pressable onPress={() => setShowSearchLogs(true)} style={[{ paddingHorizontal: 14, paddingVertical: 9, borderRadius: 12, backgroundColor: "#E9E5DA" }, appIsDark && styles.darkCard]}>
              <Text style={[{ color: "#514F45", fontSize: 13, fontWeight: "700" }, appIsDark && styles.darkPrimaryText]}>搜索日志</Text>
            </Pressable>
            <Pressable onPress={() => setTab("源")} style={[{ paddingHorizontal: 14, paddingVertical: 9, borderRadius: 12, backgroundColor: "#E9E5DA" }, appIsDark && styles.darkCard]}>
              <Text style={[{ color: "#514F45", fontSize: 13, fontWeight: "700" }, appIsDark && styles.darkPrimaryText]}>源</Text>
            </Pressable>
          </View>
        ) : tab === "源" ? null : tab === "书架" ? <Pressable onPress={() => { setTab("搜索"); setQuery(""); }} style={[styles.avatar, appIsDark && styles.darkCard]}><Text style={[styles.avatarText, appIsDark && styles.darkPrimaryText]}>搜</Text></Pressable> : <View style={[styles.avatar, appIsDark && styles.darkCard]}><Text style={[styles.avatarText, appIsDark && styles.darkPrimaryText]}>我</Text></View>}
      </View>

      {tab === "书架" && (
        <ScrollView contentContainerStyle={styles.pageContent}>
          <TextInput
            value={query}
            onChangeText={setQuery}
            placeholder="搜索书架中的书名、作者"
            placeholderTextColor="#9A9A9A"
            style={[styles.search, appIsDark && styles.darkSearch]}
            returnKeyType="search"
          />
          <View style={styles.sectionHeading}>
            <Text style={[styles.sectionTitle, appIsDark && styles.darkPrimaryText]}>我的书架</Text>
            <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
              <Text style={[styles.sectionMeta, appIsDark && styles.darkMutedText]}>{filteredBooks.length} 本藏书</Text>
              <Pressable accessibilityRole="button" accessibilityLabel={shelfView === "grid" ? "切换为列表模式" : "切换为三列网格模式"} onPress={() => {
                const nextView = shelfView === "grid" ? "list" : "grid";
                setShelfView(nextView);
                void AsyncStorage.setItem(SHELF_VIEW_STORAGE_KEY, nextView).catch(() => undefined);
              }} style={[styles.themeButton, { paddingVertical: 7, paddingHorizontal: 10 }, appIsDark && styles.darkCard]}>
                <Text style={[styles.fontButtonText, appIsDark && styles.darkPrimaryText]}>{shelfView === "grid" ? "列表" : "3×3"}</Text>
              </Pressable>
            </View>
          </View>
          {filteredBooks.length === 0 ? (
            <Text style={styles.emptyText}>{query.trim() ? "没有找到相关书籍，试试其他关键词。" : "书架还是空的。去「搜索」发现并添加喜欢的小说吧。"}</Text>
          ) : (
            <View style={shelfView === "grid" ? styles.bookGrid : undefined}>
              {filteredBooks.map((book) => (
                <Pressable key={book.id} style={[styles.bookRow, shelfView === "grid" ? styles.bookGridCard : undefined, appIsDark && styles.darkCard]} onPress={() => openBook(book)} onLongPress={() => removeBookFromShelf(book)} delayLongPress={550}>
                  <View style={shelfView === "grid" ? styles.bookGridCoverWrap : { position: "relative" }}>
                    <BookCover
                      book={book}
                      grid={shelfView === "grid"}
                      failedCoverUrls={failedCoverUrls}
                      onCoverError={(url) => setFailedCoverUrls((current) => ({ ...current, [url]: true }))}
                    />
                    {!!book.unreadUpdateCount && <View style={styles.updateBadge}><Text style={styles.updateBadgeText}>有更新</Text></View>}
                  </View>
                  <View style={shelfView === "grid" ? styles.bookGridInfo : styles.bookInfo}>
                    <Text style={[shelfView === "grid" ? styles.bookGridTitle : styles.bookTitle, appIsDark && styles.darkPrimaryText]} numberOfLines={2}>{book.title}</Text>
                    <Text style={[shelfView === "grid" ? styles.bookGridAuthor : styles.bookAuthor, appIsDark && styles.darkSecondaryText]} numberOfLines={1}>{book.author}</Text>
                    {shelfView === "list" && !!book.description && <Text style={[styles.bookDescription, appIsDark && styles.darkMutedText]} numberOfLines={2}>{book.description}</Text>}
                    <View style={styles.progressTrack}><View style={[styles.progressFill, { width: `${book.progress}%` as `${number}%` }]} /></View>
                    <Text style={[styles.progressText, appIsDark && styles.darkMutedText]}>{book.progress > 0 ? "已读 " + book.progress + "%" : "尚未开始"}</Text>
                  </View>
                </Pressable>
              ))}
            </View>
          )}
          <Text style={[styles.storageNote, appIsDark && styles.darkMutedText]}>书架和阅读进度保存在当前设备。长按书籍可将其移出书架。</Text>
        </ScrollView>
      )}

      {tab === "搜索" && (
        <ScrollView contentContainerStyle={styles.pageContent} keyboardShouldPersistTaps="handled">
          {!!onlineQuery.trim() && (
            <View style={{ marginBottom: 18 }}>
              <Text style={[styles.sourceTitle, appIsDark && styles.darkPrimaryText, { marginBottom: 10 }]}>书架内匹配</Text>
              {books.filter((book) => (book.title + book.author).toLocaleLowerCase().includes(onlineQuery.trim().toLocaleLowerCase())).length === 0
                ? <Text style={[styles.note, appIsDark && styles.darkMutedText]}>书架中没有匹配项，下面继续搜索全部书源。</Text>
                : books.filter((book) => (book.title + book.author).toLocaleLowerCase().includes(onlineQuery.trim().toLocaleLowerCase())).map((book) => (
                  <Pressable key={book.id} onPress={() => void openBook(book)} style={[styles.historyRow, appIsDark && styles.darkCard]}>
                    <View style={styles.historyInfo}>
                      <Text style={[styles.bookTitle, appIsDark && styles.darkPrimaryText]}>{book.title}</Text>
                      <Text style={[styles.bookAuthor, appIsDark && styles.darkSecondaryText]}>{book.author} · 书架藏书</Text>
                    </View>
                    <Text style={styles.chevron}>›</Text>
                  </Pressable>
                ))}
            </View>
          )}
          <View style={[styles.onlineSearchCard, appIsDark && styles.darkCard]}>
            <View style={{ flexDirection: "row", alignItems: "center", gap: 10 }}>
              <TextInput
                value={onlineQuery}
                onChangeText={(value) => { setOnlineQuery(value); setSearchMessage(""); }}
                placeholder="输入小说名称或关键词"
                placeholderTextColor="#9A9A9A"
                style={[styles.searchInput, appIsDark && styles.darkInput, { flex: 1, marginBottom: 0 }]}
                returnKeyType="search"
                onSubmitEditing={() => { void searchOnlineNovels(); }}
                editable={!searching}
              />
              {!!onlineQuery && <Pressable onPress={() => { setOnlineQuery(""); setOnlineResults([]); setSearchSummary(""); setSearchMessage(""); }} disabled={searching} style={{ paddingVertical: 10, paddingHorizontal: 3 }}>
                <Text style={[{ color: "#65745D", fontSize: 13, fontWeight: "700" }, appIsDark && styles.darkPrimaryText]}>取消</Text>
              </Pressable>}
            </View>
            <Pressable style={[styles.onlineSearchButton, searching && styles.importButtonDisabled]} onPress={() => { void searchOnlineNovels(); }} disabled={searching}>
              {searching ? <ActivityIndicator color="#FFFFFF" /> : <Text style={styles.importButtonText}>搜索小说</Text>}
            </Pressable>
          </View>
          <View style={{ marginBottom: 18 }}>
            <Text style={[styles.sourceTitle, appIsDark && styles.darkPrimaryText, { marginBottom: 11 }]}>热门搜索</Text>
            <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 9 }}>
              {HOT_SEARCH_TERMS.map((item, index) => (
                <Pressable key={item} onPress={() => { setOnlineQuery(item); void searchOnlineNovels(item); }} style={{ flexDirection: "row", alignItems: "center", paddingHorizontal: 13, paddingVertical: 9, borderRadius: 18, backgroundColor: appIsDark ? "#30362F" : "#F0F0EB", borderWidth: 1, borderColor: appIsDark ? "#41483F" : "#E8E7E0" }}>
                  <Text style={{ color: index < 3 ? "#A66D62" : (appIsDark ? "#E8E8E0" : "#55564E"), fontSize: 11, fontWeight: "800", marginRight: 6 }}>{index + 1}</Text>
                  <Text style={{ color: appIsDark ? "#E8E8E0" : "#55564E", fontSize: 12 }}>{item}</Text>
                </Pressable>
              ))}
            </View>
          </View>
          {searchHistory.length > 0 && (
            <View style={{ marginBottom: 18 }}>
              <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", marginBottom: 11 }}>
                <Text style={[styles.sourceTitle, appIsDark && styles.darkPrimaryText]}>搜索历史</Text>
                <Pressable onPress={() => Alert.alert("清空搜索历史", "确定清空最近 10 条搜索记录吗？", [{ text: "取消", style: "cancel" }, { text: "清空", style: "destructive", onPress: () => setSearchHistory([]) }])}>
                  <Text style={styles.sourceActionText}>清空</Text>
                </Pressable>
              </View>
              <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 9 }}>
                {searchHistory.map((item) => (
                  <Pressable key={item} onPress={() => { setOnlineQuery(item); void searchOnlineNovels(item); }} style={{ paddingHorizontal: 14, paddingVertical: 9, borderRadius: 18, backgroundColor: appIsDark ? "#30362F" : "#F0F0EB", borderWidth: 1, borderColor: appIsDark ? "#41483F" : "#E8E7E0" }}>
                    <Text style={[{ color: appIsDark ? "#E8E8E0" : "#55564E", fontSize: 12 }]}>{item}</Text>
                  </Pressable>
                ))}
              </View>
            </View>
          )}
          {!!searchSummary && <Text style={styles.searchSummary}>{searchSummary}</Text>}
          {searching && <View style={styles.searchLoading}><ActivityIndicator color="#65745D" /><Text style={styles.note}>正在搜索，请稍候…</Text></View>}
          {!!searchMessage && <Text style={styles.searchFeedback}>{searchMessage}</Text>}
          {onlineResults.length > 0 && (
            <View style={styles.searchResultGrid}>
              {onlineResults.map((item) => {
                const coverUrl = (item.cachedCoverUri && !failedCoverUrls[item.cachedCoverUri] ? item.cachedCoverUri : undefined) || (item.coverUrl && !failedCoverUrls[item.coverUrl] ? item.coverUrl : undefined) || item.sources.find((entry) => !!entry.summary.coverUrl && !failedCoverUrls[entry.summary.coverUrl as string])?.summary.coverUrl;
                return (
                <Pressable key={item.id} accessibilityRole="button" accessibilityLabel={"打开《" + item.title + "》详情"} hitSlop={6} style={styles.searchResultTile} onPress={() => openSearchNovel(item)}>
                  {coverUrl ? (
                    <Image source={{ uri: coverUrl }} style={styles.searchResultCover} resizeMode="cover" onError={() => { setFailedCoverUrls((current) => ({ ...current, [coverUrl]: true })); void recoverQQCoverForResult(item, searchRequestIdRef.current, true); }} />
                  ) : (
                    <View style={[styles.searchResultCover, styles.searchResultCoverFallback]}>
                      <Text style={styles.searchResultFallbackTitle} numberOfLines={4}>{item.title}</Text>
                      <Text style={styles.searchResultFallbackLabel}>小说封面</Text>
                    </View>
                  )}
                  <Text style={[styles.searchResultTitle, appIsDark && styles.darkPrimaryText]} numberOfLines={2}>{item.title}</Text>
                  {!!item.author && <Text style={[styles.searchResultAuthor, appIsDark && styles.darkMutedText]} numberOfLines={1}>{item.author}</Text>}
                </Pressable>
                );
              })}
            </View>
          )}
          {!searching && onlineResults.length === 0 && !searchMessage && (
            <Text style={styles.emptyText}>输入书名开始搜索。需要先在搜索页右上角「源」中添加书源订阅。</Text>
          )}
        </ScrollView>
      )}

      {tab === "源" && (
        <ScrollView contentContainerStyle={styles.pageContent} keyboardShouldPersistTaps="handled">
          <View style={[styles.sourceCard, appIsDark && styles.darkCard]}>
            <Text style={[styles.sourceTitle, appIsDark && styles.darkPrimaryText]}>添加订阅</Text>
            <TextInput
              value={subscriptionUrl}
              onChangeText={(value) => { setSubscriptionUrl(value); setSubscriptionUrlMessage(""); }}
              placeholder="请输入书源订阅链接"
              placeholderTextColor="#A39F94"
              autoCapitalize="none"
              autoCorrect={false}
              keyboardType="url"
              style={[styles.searchInput, { marginTop: 8 }]}
            />
            <View style={{ flexDirection: "row", gap: 7, marginTop: 12 }}>
              <Pressable style={[styles.importButton, { flex: 1, marginTop: 0 }, (!subscriptionUrl.trim() || subscriptionLoading) && styles.importButtonDisabled]} disabled={!subscriptionUrl.trim() || subscriptionLoading} onPress={() => void importSubscriptionFromUrl("add")}>
                {subscriptionLoading ? <ActivityIndicator color="#FFFFFF" /> : <Text style={styles.importButtonText}>添加订阅</Text>}
              </Pressable>
              <Pressable style={[styles.importButton, styles.updateSubscriptionButton, { flex: 1, marginTop: 0 }, (!subscriptionUrl.trim() || subscriptionLoading) && styles.importButtonDisabled]} disabled={!subscriptionUrl.trim() || subscriptionLoading} onPress={() => void importSubscriptionFromUrl("update")}>
                {subscriptionLoading ? <ActivityIndicator color="#65745D" /> : <Text style={styles.updateSubscriptionButtonText}>更新订阅</Text>}
              </Pressable>
              <Pressable style={[styles.importButton, { flex: 1, marginTop: 0 }, (!sources.length || testingSourceIds.length > 0) && styles.importButtonDisabled]} disabled={!sources.length || testingSourceIds.length > 0} onPress={() => { if (selectedSourceIds.length) void testSelectedSources(); else void (async () => { for (const source of sources) await testOneSource(source); })(); }}>
                <Text style={styles.importButtonText}>测试源</Text>
              </Pressable>
            </View>
            {!!subscriptionUrlMessage && <Text style={styles.sourceMessage}>{subscriptionUrlMessage}</Text>}
          </View>
          <View style={[styles.sourceCard, appIsDark && styles.darkCard, { marginTop: 14 }]}>
            <View style={styles.sourceListHeading}>
              <Text style={[styles.sourceTitle, appIsDark && styles.darkPrimaryText]}>书源列表（{sources.length + (Object.keys(bookAliasMap).length > 0 ? 1 : 0)}）</Text>
              <View style={{ flexDirection: "row", alignItems: "center", gap: 12 }}>
                <Pressable onPress={() => void exportSourceFailures()}><Text style={styles.sourceActionText}>导出</Text></Pressable>
                <Pressable onPress={() => setSourcesCollapsed((value) => !value)}><Text style={styles.sourceActionText}>{sourcesCollapsed ? "展开" : "折叠"}</Text></Pressable>
                <Pressable onPress={toggleAllVisibleSources}><Text style={styles.sourceActionText}>{filteredSources.length > 0 && filteredSources.every((item) => selectedSourceIds.includes(item.id)) ? "取消全选" : "全选"}</Text></Pressable>
              </View>
            </View>
            
            <View style={{ flexDirection: "row", gap: 8, marginTop: 12 }}>
              {(["全部", "成功源", "失败源"] as const).map((filter) => <Pressable key={filter} onPress={() => setSourceFilter(filter)} style={[styles.sourceFilterButton, sourceFilter === filter && styles.sourceFilterActive]}><Text style={[styles.sourceFilterText, sourceFilter === filter && styles.sourceFilterTextActive]}>{filter}</Text></Pressable>)}
            </View>
            {Object.keys(bookAliasMap).length > 0 && <View style={[styles.sourceItem, appIsDark && styles.darkCard, { marginTop: 10 }]}>
              <View style={styles.sourceItemInfo}>
                <Text style={[styles.sourceItemTitle, appIsDark && styles.darkPrimaryText]}>小说别名库 · 特殊源</Text>
                <Text style={[styles.sourceItemUrl, appIsDark && styles.darkMutedText]}>{Object.keys(bookAliasMap).length} 条别名映射已启用，不参与正文抓取</Text>
                <Text style={[styles.sourceItemStatus, appIsDark && styles.darkSecondaryText]}>已启用 · 搜索时自动转换为真实书名</Text>
              </View>
            </View>}
            {selectedSourceIds.length > 0 && <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8, marginTop: 12 }}>
              <Text style={[styles.sourceMessage, { alignSelf: "center" }]}>已选 {selectedSourceIds.length} 个</Text>
              <Pressable style={styles.sourceAction} onPress={() => void testSelectedSources()}><Text style={styles.sourceActionText}>测试</Text></Pressable>
              <Pressable style={styles.sourceAction} onPress={() => bulkSetSourceEnabled(true)}><Text style={styles.sourceActionText}>启用</Text></Pressable>
              <Pressable style={styles.sourceAction} onPress={() => bulkSetSourceEnabled(false)}><Text style={styles.sourceActionText}>停用</Text></Pressable>
              <Pressable style={styles.sourceAction} onPress={bulkDeleteSources}><Text style={styles.sourceDeleteText}>删除</Text></Pressable>
            </View>}
            {!!sourceTestMessage && <Text style={styles.sourceMessage}>{sourceTestMessage}</Text>}
            {!sourcesCollapsed && (filteredSources.length === 0 ? <Text style={[styles.note, appIsDark && styles.darkMutedText, { marginTop: 14 }]}>{sources.length ? "当前分类没有书源。" : "还没有书源，请先添加订阅。"}</Text> : filteredSources.map((source) => (
              <View key={source.id} style={[styles.sourceItem, appIsDark && styles.darkCard, { marginTop: 10 }]}>
                <Pressable onPress={() => toggleSelectedSource(source.id)} style={styles.sourceSelect}><Text style={styles.sourceSelectText}>{selectedSourceIds.includes(source.id) ? "☑" : "□"}</Text></Pressable>
                <View style={styles.sourceItemInfo}>
                  <Text style={[styles.sourceItemTitle, appIsDark && styles.darkPrimaryText]} numberOfLines={1}>{source.name}</Text>
                  <Text style={[styles.sourceItemUrl, appIsDark && styles.darkMutedText]} numberOfLines={1}>{source.baseUrl}</Text>
                  <Text style={[styles.sourceItemStatus, appIsDark && styles.darkSecondaryText]}>{source.healthLevel || "待检测"} · {source.enabled ? "已启用" : "已停用"}</Text>
                  {source.healthStages ? <Text style={[styles.sourceItemUrl, appIsDark && styles.darkMutedText]} numberOfLines={3}>{Object.entries(source.healthStages).map(([key, value]) => key + " " + (value.ok ? "✓" : "×") + " " + value.message).join("；")}</Text> : null}
                </View>
                <View style={styles.sourceItemActions}>
                  <Pressable style={styles.sourceAction} disabled={testingSourceIds.includes(source.id)} onPress={() => void testOneSource(source)}><Text style={styles.sourceActionText}>{testingSourceIds.includes(source.id) ? "检测中" : "测试"}</Text></Pressable>
                  <Pressable style={styles.sourceAction} onPress={() => setSources((current) => current.map((item) => item.id === source.id ? { ...item, enabled: !item.enabled } : item))}><Text style={styles.sourceActionText}>{source.enabled ? "☑ 选中使用" : "□ 选中不使用"}</Text></Pressable>
                  <Pressable onPress={() => Alert.alert("删除书源", "确定删除「" + source.name + "」？", [{ text: "取消", style: "cancel" }, { text: "删除", style: "destructive", onPress: () => { setSources((current) => current.filter((item) => item.id !== source.id)); setSelectedSourceIds((current) => current.filter((id) => id !== source.id)); } }])}><Text style={styles.sourceDeleteText}>删除</Text></Pressable>
                </View>
              </View>
            )))}
          </View>
        </ScrollView>
      )}

      {tab === "我的" && (
        <ScrollView contentContainerStyle={styles.pageContent}>
          <View style={[styles.profileCard, appIsDark && styles.darkCard]}>
            <View style={styles.avatarLarge}><Text style={styles.avatarLargeText}>阅</Text></View>
            <Text style={[styles.profileTitle, appIsDark && styles.darkPrimaryText]}>我的阅读空间</Text>
            <Text style={[styles.note, appIsDark && styles.darkMutedText]}>本地阅读器 · 持续开发中</Text>
          </View>
          <Pressable style={[styles.settingRow, appIsDark && styles.darkCard]} onPress={() => setShowReadingHistory(true)}>
            <Text style={[styles.settingText, appIsDark && styles.darkPrimaryText]}>最近阅读</Text>
            <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
              <Text style={[styles.settingValue, appIsDark && styles.darkSecondaryText]}>{readingHistory.length} 条记录</Text>
              <Text style={[styles.chevron, appIsDark && styles.darkMutedText]}>›</Text>
            </View>
          </Pressable>
          <View style={[styles.updateCard, appIsDark && styles.darkCard]}>
            <View style={styles.updateHeader}>
              <Pressable accessibilityRole="button" accessibilityLabel="检测应用更新" disabled={appUpdateBusy} onPress={() => void checkForAppUpdate(false)} style={styles.updateIcon}><Text style={styles.updateIconText}>↻</Text></Pressable>
              <View style={styles.updateHeaderInfo}>
                <Text style={[styles.updateTitle, appIsDark && styles.darkPrimaryText]}>应用在线更新</Text>
                <Text style={styles.updateVersion}>当前版本：{Constants.expoConfig?.version || "1.0.0"} · {Updates.isEnabled ? "在线更新已启用" : "等待云端配置"}</Text>
              </View>
              {appUpdateBusy ? <ActivityIndicator color="#65745D" /> : null}
            </View>
            <Text style={styles.updateStatus}>{appUpdateStatus}</Text>
            {appReleaseAvailable && appReleaseUrl ? (
              <Pressable style={styles.forceUpdateRetry} onPress={() => {
                void Linking.openURL(appReleaseUrl).catch(() => setAppUpdateStatus("无法打开 GitHub 正式版页面，请检查网络后重试"));
              }}>
                <Text style={styles.forceUpdateRetryText}>下载正式版 IPA（v{appReleaseVersion}）</Text>
              </Pressable>
            ) : null}
            {appUpdateCheckedAt ? <Text style={styles.updateTime}>上次检查：{new Date(appUpdateCheckedAt).toLocaleString()}</Text> : null}
            {appUpdateDownloaded ? (
              <Pressable style={styles.updatePrimaryButton} onPress={applyAppUpdate}>
                <Text style={styles.updatePrimaryText}>立即重启并应用更新</Text>
              </Pressable>
            ) : appUpdateAvailable ? (
              <Pressable style={[styles.updatePrimaryButton, appUpdateBusy && styles.updateButtonDisabled]} disabled={appUpdateBusy} onPress={downloadAppUpdate}>
                <Text style={styles.updatePrimaryText}>下载并安装更新</Text>
              </Pressable>
            ) : null}
            <Text style={styles.updateFootnote}>仅支持手动检查和下载更新。涉及 iOS 原生组件、权限或底层依赖的改动仍需重新构建并重新签名安装。</Text>
          </View>
          <View style={[styles.appearanceCard, appIsDark && styles.darkCard]}>
            <Text style={[styles.settingText, appIsDark && styles.darkPrimaryText]}>外观主题</Text>
            <View style={styles.appearanceOptions}>
              {([{ value: "light", label: "白色主题" }, { value: "dark", label: "黑色主题" }] as const).map((option) => (
                <Pressable key={option.value} onPress={() => setAppearanceMode(option.value)} style={[styles.appearanceOption, appearanceMode === option.value && styles.appearanceOptionActive]}>
                  <Text style={[styles.appearanceOptionText, appearanceMode === option.value && styles.appearanceOptionTextActive]}>{option.label}</Text>
                </Pressable>
              ))}
            </View>
          </View>
        </ScrollView>
      )}

      <View style={[styles.tabBar, appIsDark && styles.darkCard]}>
        {(["书架", "搜索", "我的"] as Tab[]).map((item) => (
          <Pressable key={item} onPress={() => { setTab(item); setQuery(""); }} style={styles.tabItem}>
            <Text style={[styles.tabIcon, appIsDark && styles.darkMutedText, tab === item && styles.tabIconActive]}>
              {item === "书架" ? "▤" : item === "搜索" ? "⌕" : "◯"}
            </Text>
            <Text style={[styles.tabLabel, appIsDark && styles.darkMutedText, tab === item && styles.tabLabelActive]}>{item}</Text>
          </Pressable>
        ))}
      </View>

      <Modal
        visible={(appUpdateAvailable || appUpdateDownloaded || appReleaseAvailable) && !appUpdateDismissed}
        animationType="fade"
        transparent
        statusBarTranslucent
        onRequestClose={() => {
          if (!appUpdateBusy) setAppUpdateDismissed(true);
        }}
      >
        <View style={styles.forceUpdateOverlay}>
          <View style={styles.forceUpdateCard}>
            <View style={styles.forceUpdateIcon}>
              <Text style={styles.forceUpdateIconText}>↑</Text>
            </View>
            <Text style={styles.forceUpdateTitle}>发现新版本</Text>
            <Text style={styles.forceUpdateSubtitle}>已分别检查 OTA 热更新和 GitHub 正式 IPA 版本</Text>
            <View style={styles.forceUpdateNotice}>
              <Text style={styles.forceUpdateNoticeText}>
                {appUpdateDownloaded
                  ? "更新包已下载完成。重启应用后将自动切换到新版本。"
                  : appUpdateStatus}
              </Text>
            </View>
            {appReleaseAvailable && appReleaseUrl ? (
              <Pressable style={styles.forceUpdateButton} onPress={() => {
                void Linking.openURL(appReleaseUrl).catch(() => setAppUpdateStatus("无法打开 GitHub 正式版页面，请检查网络后重试"));
              }}>
                <Text style={styles.forceUpdateButtonText}>下载正式版 IPA（v{appReleaseVersion}）</Text>
              </Pressable>
            ) : null}
            {appUpdateBusy ? (
              <View style={styles.forceUpdateProgress}>
                <ActivityIndicator size="small" color="#FFFFFF" />
                <Text style={styles.forceUpdateProgressText}>{appUpdateStatus}</Text>
              </View>
            ) : appUpdateDownloaded ? (
              <Pressable style={styles.forceUpdateButton} onPress={applyAppUpdate}>
                <Text style={styles.forceUpdateButtonText}>立即重启并应用 OTA</Text>
              </Pressable>
            ) : appUpdateAvailable ? (
              <Pressable style={styles.forceUpdateButton} onPress={downloadAppUpdate}>
                <Text style={styles.forceUpdateButtonText}>下载并安装 OTA 热更新</Text>
              </Pressable>
            ) : null}
            {!appUpdateBusy && !appUpdateDownloaded ? (
              <Pressable style={styles.forceUpdateRetry} onPress={() => void checkForAppUpdate(false)}>
                <Text style={styles.forceUpdateRetryText}>重新检查更新</Text>
              </Pressable>
            ) : null}
            {!appUpdateBusy ? (
              <Pressable style={styles.forceUpdateRetry} onPress={() => setAppUpdateDismissed(true)}>
                <Text style={styles.forceUpdateRetryText}>稍后更新</Text>
              </Pressable>
            ) : null}
            <Text style={styles.forceUpdateFootnote}>更新失败不会删除当前版本；你可以稍后重试。原生组件、权限或底层依赖变更仍需重新安装新版本。</Text>
          </View>
        </View>
      </Modal>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  safe: { flex: 1, backgroundColor: "#F8F7F3" },
  appDarkBackground: { backgroundColor: "#171916" },
  darkAccentButton: { backgroundColor: "#586B50" },
  darkSourceChoiceSelected: { backgroundColor: "#343B32", borderColor: "#829078" },
  darkTopBar: { backgroundColor: "#171916" },
  darkPrimaryText: { color: "#E8E8E0" },
  darkEyebrow: { color: "#9AA394" },
  darkSecondaryText: { color: "#B0B5A9" },
  darkMutedText: { color: "#92998C" },
  darkInput: { backgroundColor: "#252923", color: "#E8E8E0", borderColor: "#3A4038" },
  darkSearch: { backgroundColor: "#252923", color: "#E8E8E0", borderColor: "#3A4038" },
  darkCard: { backgroundColor: "#252923", borderColor: "#3A4038" },
  shelfViewToggle: { width: 34, height: 34, borderRadius: 10, alignItems: "center", justifyContent: "center", backgroundColor: "#EAECE5" },
  shelfViewToggleText: { color: "#65745D", fontSize: 21, fontWeight: "700" },
  bookGrid: { flexDirection: "row", flexWrap: "wrap", justifyContent: "space-between", rowGap: 14 },
  bookGridCard: { width: "31.7%", flexDirection: "column", alignItems: "stretch", padding: 7, marginBottom: 0, borderRadius: 13 },
  bookGridCoverWrap: { width: "100%", position: "relative" },
  gridCover: { width: "100%", height: 132, borderRadius: 8, padding: 9 },
  bookGridInfo: { paddingLeft: 0, paddingTop: 7, width: "100%" },
  bookGridTitle: { color: "#292A24", fontSize: 11, lineHeight: 15, fontWeight: "800", minHeight: 30 },
  bookGridAuthor: { color: "#928D80", fontSize: 9, marginTop: 3 },
  updateBadge: { position: "absolute", top: 6, right: 0, backgroundColor: "#D94B43", paddingHorizontal: 7, paddingVertical: 4, borderTopLeftRadius: 7, borderBottomLeftRadius: 7 },
  updateBadgeText: { color: "#FFFFFF", fontSize: 9, fontWeight: "800" },
  appearanceCard: { backgroundColor: "#FFFFFF", borderRadius: 16, borderWidth: 1, borderColor: "#EEECE5", padding: 16, marginTop: 16 },
  appearanceOptions: { flexDirection: "row", gap: 8, marginTop: 12 },
  appearanceOption: { flex: 1, minHeight: 38, borderRadius: 10, backgroundColor: "#F1F0EA", alignItems: "center", justifyContent: "center" },
  appearanceOptionActive: { backgroundColor: "#DDE5D6", borderWidth: 1, borderColor: "#8A9A7C" },
  appearanceOptionText: { color: "#777368", fontSize: 11, fontWeight: "700" },
  appearanceOptionTextActive: { color: "#52634A" },
  loading: { alignItems: "center", justifyContent: "center" },
  loadingText: { color: "#777368", marginTop: 14, fontSize: 13 },
  topBar: { paddingHorizontal: 24, paddingTop: 16, paddingBottom: 18, flexDirection: "row", alignItems: "center", justifyContent: "space-between" },
  eyebrow: { color: "#9A927F", fontSize: 10, letterSpacing: 2, fontWeight: "700" },
  pageTitle: { color: "#25251F", fontSize: 30, fontWeight: "800", marginTop: 5 },
  avatar: { width: 42, height: 42, borderRadius: 21, backgroundColor: "#E9E5DA", alignItems: "center", justifyContent: "center" },
  avatarText: { color: "#6F695B", fontSize: 17, fontWeight: "700" },
  pageContent: { paddingHorizontal: 22, paddingBottom: 30 },
  welcomeCard: { backgroundColor: "#343B32", borderRadius: 22, padding: 22, marginBottom: 20 },
  welcomeEyebrow: { color: "#C7CDBE", fontSize: 10, letterSpacing: 2, fontWeight: "700" },
  welcomeTitle: { color: "#FFFFFF", fontSize: 22, lineHeight: 31, fontWeight: "700", marginTop: 13, maxWidth: 270 },
  welcomeSub: { color: "#D0D4C9", fontSize: 13, marginTop: 10 },
  search: { height: 48, borderRadius: 14, backgroundColor: "#FFFFFF", paddingHorizontal: 16, color: "#25251F", fontSize: 14, marginBottom: 25, borderWidth: 1, borderColor: "#EEECE5" },
  sectionHeading: { flexDirection: "row", justifyContent: "space-between", alignItems: "center", marginBottom: 15 },
  sectionTitle: { color: "#292A24", fontSize: 18, fontWeight: "800", marginBottom: 14 },
  sectionMeta: { color: "#999486", fontSize: 12 },
  bookRow: { flexDirection: "row", backgroundColor: "#FFFFFF", borderRadius: 17, padding: 12, marginBottom: 12, borderWidth: 1, borderColor: "#F0EEE8" },
  cover: { width: 76, height: 104, borderRadius: 8, padding: 9, justifyContent: "space-between" },
  coverTitle: { color: "#45483E", fontSize: 13, lineHeight: 18, fontWeight: "800" },
  coverRule: { height: 1, backgroundColor: "#77786C", opacity: 0.35 },
  coverAuthor: { color: "#66695F", fontSize: 9 },
  bookInfo: { flex: 1, paddingLeft: 13, paddingVertical: 2 },
  bookTitle: { color: "#292A24", fontSize: 16, fontWeight: "800" },
  bookAuthor: { color: "#928D80", fontSize: 11, marginTop: 5 },
  bookDescription: { color: "#77766E", fontSize: 11, lineHeight: 17, marginTop: 8 },
  progressTrack: { height: 3, backgroundColor: "#EEECE5", borderRadius: 3, marginTop: 10 },
  progressFill: { height: 3, backgroundColor: "#75836B", borderRadius: 3 },
  progressText: { color: "#989487", fontSize: 10, marginTop: 5 },
  emptyText: { color: "#888477", textAlign: "center", paddingVertical: 30, fontSize: 13 },
  storageNote: { color: "#AAA69B", fontSize: 11, textAlign: "center", marginTop: 12 },
  onlineSearchCard: { backgroundColor: "#FFFFFF", borderRadius: 18, padding: 16, borderWidth: 1, borderColor: "#EEECE5", marginBottom: 16 },
  searchInput: { minHeight: 48, borderRadius: 12, backgroundColor: "#F8F7F3", paddingHorizontal: 14, color: "#25251F", fontSize: 14, borderWidth: 1, borderColor: "#EEECE5" },
  onlineSearchButton: { alignItems: "center", justifyContent: "center", minHeight: 46, backgroundColor: "#65745D", borderRadius: 12, marginTop: 10 },
  searchSummary: { color: "#65745D", fontSize: 12, lineHeight: 18, marginBottom: 12 },
  searchLoading: { alignItems: "center", paddingVertical: 18 },
  searchFeedback: { color: "#9A6A50", fontSize: 12, lineHeight: 19, marginBottom: 12 },
  searchResultGrid: { flexDirection: "row", flexWrap: "wrap", justifyContent: "space-between", rowGap: 18, marginTop: 4 },
  searchResultTile: { width: "31.5%", marginBottom: 2 },
  searchResultTitle: { color: "#292A24", fontSize: 12, lineHeight: 17, fontWeight: "800", minHeight: 36, marginBottom: 7 },
  searchResultCover: { width: "100%", aspectRatio: 0.68, borderRadius: 9, backgroundColor: "#EAE9E1" },
  searchResultCoverFallback: { alignItems: "center", justifyContent: "center", padding: 9, borderWidth: 1, borderColor: "#DDDCD2" },
  searchResultFallbackTitle: { color: "#59614F", fontSize: 13, lineHeight: 19, fontWeight: "800", textAlign: "center" },
  searchResultFallbackLabel: { color: "#999486", fontSize: 9, marginTop: 10 },
  searchResultAuthor: { color: "#8D897F", fontSize: 10, marginTop: 5 },
  onlineResultCard: { backgroundColor: "#FFFFFF", borderRadius: 15, padding: 15, marginBottom: 10, borderWidth: 1, borderColor: "#EEECE5" },
  detailHeader: { height: 54, paddingHorizontal: 20, flexDirection: "row", alignItems: "center", justifyContent: "space-between" },
  detailHero: { backgroundColor: "#343B32", borderRadius: 20, padding: 22, marginBottom: 18 },
  detailTitle: { color: "#FFFFFF", fontSize: 24, lineHeight: 32, fontWeight: "800" },
  detailAuthor: { color: "#D0D4C9", fontSize: 13, marginTop: 10 },
  detailSection: { backgroundColor: "#FFFFFF", borderRadius: 17, padding: 18, marginBottom: 14, borderWidth: 1, borderColor: "#EEECE5" },
  detailDescription: { color: "#66665D", fontSize: 14, lineHeight: 24 },
  catalogLoadButton: { alignItems: "center", justifyContent: "center", minHeight: 46, backgroundColor: "#65745D", borderRadius: 12, marginTop: 14 },
  sourceSortRow: { flexDirection: "row", gap: 10, marginTop: 12 },
  sourceSortButton: { flex: 1, minHeight: 40, borderRadius: 10, backgroundColor: "#F1F0EA", alignItems: "center", justifyContent: "center", borderWidth: 1, borderColor: "#EEECE5" },
  sourceSortButtonActive: { backgroundColor: "#E9EEE5", borderColor: "#829078" },
  sourceSortText: { color: "#777368", fontSize: 12, fontWeight: "700" },
  sourceSortTextActive: { color: "#65745D" },
  sourceChoice: { minHeight: 62, backgroundColor: "#F8F7F3", borderRadius: 12, paddingHorizontal: 13, paddingVertical: 10, marginTop: 10, flexDirection: "row", alignItems: "center", borderWidth: 1, borderColor: "#EEECE5" },
  sourceChoiceSelected: { borderColor: "#829078", backgroundColor: "#F0F2EC" },
  sourceChoiceInfo: { flex: 1 },
  sourceChoiceName: { color: "#33352D", fontSize: 13, fontWeight: "700" },
  sourceChoiceLatency: { color: "#8D897F", fontSize: 10, marginTop: 5 },
  recommendTag: { color: "#65745D", fontSize: 10, fontWeight: "800", marginRight: 8 },
  selectedTag: { color: "#65745D", fontSize: 10, fontWeight: "800" },
  resultChevron: { color: "#A39F94", fontSize: 24, marginLeft: 10 },
  onlineResultInfo: { flex: 1 },
  onlineResultTitle: { color: "#292A24", fontSize: 16, fontWeight: "800" },
  onlineResultAuthor: { color: "#8D897F", fontSize: 11, marginTop: 5 },
  onlineResultDescription: { color: "#77766E", fontSize: 12, lineHeight: 18, marginTop: 8 },
  onlineResultUrl: { color: "#A09B8E", fontSize: 9, marginTop: 8 },
  categoryGrid: { flexDirection: "row", flexWrap: "wrap", gap: 12, marginTop: 5 },
  categoryCard: { width: "30%", minHeight: 82, borderRadius: 16, backgroundColor: "#EAE9E1", alignItems: "center", justifyContent: "center" },
  categoryText: { color: "#55594D", fontSize: 16, fontWeight: "700" },
  note: { color: "#918D82", fontSize: 12, lineHeight: 19, marginTop: 12 },
  sourceCard: { backgroundColor: "#FFFFFF", borderRadius: 18, padding: 20, borderWidth: 1, borderColor: "#EEECE5" },
  sourceTitle: { color: "#33352D", fontSize: 16, fontWeight: "800" },
  sourceInput: { minHeight: 170, backgroundColor: "#F8F7F3", borderRadius: 12, borderWidth: 1, borderColor: "#EEECE5", padding: 12, marginTop: 14, color: "#33352D", fontSize: 12, fontFamily: "monospace" },
  exampleButton: { alignSelf: "flex-start", marginTop: 14, paddingVertical: 8, paddingHorizontal: 12, borderRadius: 10, backgroundColor: "#EEF0E9" },
  exampleButtonText: { color: "#65745D", fontSize: 12, fontWeight: "700" },
  importButton: { alignItems: "center", backgroundColor: "#65745D", borderRadius: 12, paddingVertical: 13, marginTop: 12 },
  importButtonDisabled: { opacity: 0.45 },
  updateSubscriptionButton: { backgroundColor: "#EEF0E9", borderWidth: 1, borderColor: "#D8DED2" },
  updateSubscriptionButtonText: { color: "#65745D", fontSize: 13, fontWeight: "800" },
  importLocalButton: { minHeight: 42, borderRadius: 12, borderWidth: 1, borderColor: "#D8DED2", backgroundColor: "#EEF0E9", alignItems: "center", justifyContent: "center", marginTop: -12, marginBottom: 22 },
  importLocalButtonText: { color: "#65745D", fontSize: 12, fontWeight: "800" },
  importButtonText: { color: "#FFFFFF", fontSize: 13, fontWeight: "800" },
  sourceMessage: { color: "#65745D", fontSize: 12, lineHeight: 18, marginTop: 10 },
  sourceListHeading: { flexDirection: "row", alignItems: "center", justifyContent: "space-between", marginTop: 24 },
  sourceFilterButton: { paddingVertical: 8, paddingHorizontal: 14, borderRadius: 10, backgroundColor: "#F1F0EA" },
  sourceFilterActive: { backgroundColor: "#65745D" },
  sourceFilterText: { color: "#777368", fontSize: 11, fontWeight: "700" },
  sourceFilterTextActive: { color: "#FFFFFF" },
  sourceSelect: { paddingRight: 10, paddingVertical: 10 },
  sourceSelectText: { color: "#65745D", fontSize: 19 },
  sourceItem: { flexDirection: "row", alignItems: "center", backgroundColor: "#FFFFFF", borderRadius: 15, padding: 14, marginBottom: 10, borderWidth: 1, borderColor: "#EEECE5" },
  sourceItemInfo: { flex: 1, paddingRight: 8 },
  sourceItemTitle: { color: "#33352D", fontSize: 14, fontWeight: "800" },
  sourceItemUrl: { color: "#8D897F", fontSize: 10, marginTop: 5 },
  sourceItemStatus: { color: "#8D987F", fontSize: 10, marginTop: 5 },
  sourceItemActions: { alignItems: "flex-end", gap: 9 },
  sourceAction: { paddingVertical: 5, paddingHorizontal: 9, backgroundColor: "#EEF0E9", borderRadius: 8 },
  sourceActionText: { color: "#65745D", fontSize: 11, fontWeight: "700" },
  sourceDeleteText: { color: "#A66D62", fontSize: 11, fontWeight: "700" },
  historyRow: { minHeight: 76, backgroundColor: "#FFFFFF", borderRadius: 15, padding: 14, marginBottom: 10, flexDirection: "row", alignItems: "center", borderWidth: 1, borderColor: "#EEECE5" },
  historyInfo: { flex: 1, paddingRight: 10 },
  updateCard: { backgroundColor: "#FFFFFF", borderRadius: 18, padding: 17, marginBottom: 16, borderWidth: 1, borderColor: "#EAE8E0" },
  updateHeader: { flexDirection: "row", alignItems: "center" },
  updateIcon: { width: 42, height: 42, borderRadius: 13, backgroundColor: "#EEF0E9", alignItems: "center", justifyContent: "center", marginRight: 12 },
  updateIconText: { color: "#65745D", fontSize: 26, fontWeight: "700" },
  updateHeaderInfo: { flex: 1 },
  updateTitle: { color: "#33352D", fontSize: 15, fontWeight: "800" },
  updateVersion: { color: "#999486", fontSize: 10, marginTop: 5 },
  updateStatus: { color: "#65745D", fontSize: 12, lineHeight: 19, marginTop: 14 },
  updateTime: { color: "#AAA69B", fontSize: 10, marginTop: 4 },
  updatePrimaryButton: { minHeight: 43, borderRadius: 11, backgroundColor: "#65745D", alignItems: "center", justifyContent: "center", marginTop: 13 },
  updatePrimaryText: { color: "#FFFFFF", fontSize: 12, fontWeight: "800" },
  updateSecondaryButton: { minHeight: 43, borderRadius: 11, backgroundColor: "#EEF0E9", alignItems: "center", justifyContent: "center", marginTop: 13 },
  updateSecondaryText: { color: "#65745D", fontSize: 12, fontWeight: "800" },
  updateButtonDisabled: { opacity: 0.5 },
  updateFootnote: { color: "#AAA69B", fontSize: 10, lineHeight: 16, marginTop: 11 },
  forceUpdateOverlay: { flex: 1, backgroundColor: "rgba(24, 27, 23, 0.78)", alignItems: "center", justifyContent: "center", paddingHorizontal: 25 },
  forceUpdateCard: { width: "100%", maxWidth: 390, backgroundColor: "#F8F7F3", borderRadius: 24, padding: 24, alignItems: "center" },
  forceUpdateIcon: { width: 58, height: 58, borderRadius: 18, backgroundColor: "#E7ECE2", alignItems: "center", justifyContent: "center", marginBottom: 17 },
  forceUpdateIconText: { color: "#65745D", fontSize: 34, fontWeight: "800" },
  forceUpdateTitle: { color: "#292A24", fontSize: 22, fontWeight: "800" },
  forceUpdateSubtitle: { color: "#77766E", fontSize: 12, marginTop: 9, textAlign: "center" },
  forceUpdateNotice: { width: "100%", backgroundColor: "#EEEFE9", borderRadius: 13, padding: 14, marginTop: 20 },
  forceUpdateNoticeText: { color: "#62665B", fontSize: 12, lineHeight: 19, textAlign: "center" },
  forceUpdateProgress: { width: "100%", minHeight: 46, borderRadius: 12, backgroundColor: "#65745D", flexDirection: "row", alignItems: "center", justifyContent: "center", gap: 10, marginTop: 17 },
  forceUpdateProgressText: { color: "#FFFFFF", fontSize: 12, fontWeight: "700" },
  forceUpdateButton: { width: "100%", minHeight: 48, borderRadius: 12, backgroundColor: "#65745D", alignItems: "center", justifyContent: "center", marginTop: 17 },
  forceUpdateButtonText: { color: "#FFFFFF", fontSize: 13, fontWeight: "800" },
  forceUpdateRetry: { paddingVertical: 12, paddingHorizontal: 18, marginTop: 4 },
  forceUpdateRetryText: { color: "#65745D", fontSize: 12, fontWeight: "700" },
  forceUpdateFootnote: { color: "#AAA69B", fontSize: 10, lineHeight: 16, textAlign: "center", marginTop: 12 },
  profileCard: { alignItems: "center", backgroundColor: "#FFFFFF", borderRadius: 20, padding: 25, marginBottom: 16 },
  avatarLarge: { width: 68, height: 68, borderRadius: 34, backgroundColor: "#E9E5DA", alignItems: "center", justifyContent: "center" },
  avatarLargeText: { color: "#6F695B", fontSize: 25, fontWeight: "800" },
  profileTitle: { color: "#292A24", fontSize: 18, fontWeight: "800", marginTop: 12 },
  settingRow: { height: 55, backgroundColor: "#FFFFFF", borderRadius: 13, paddingHorizontal: 16, flexDirection: "row", alignItems: "center", justifyContent: "space-between", marginBottom: 9 },
  settingText: { color: "#44443D", fontSize: 14 },
  settingValue: { color: "#75836B", fontSize: 12 },
  chevron: { color: "#A39F94", fontSize: 24 },
  tabBar: { height: 68, backgroundColor: "#FFFFFF", borderTopWidth: 1, borderTopColor: "#EEECE5", flexDirection: "row", justifyContent: "space-around", alignItems: "center", paddingBottom: 5 },
  tabItem: { alignItems: "center", justifyContent: "center", width: "25%" },
  tabIcon: { color: "#AAA69B", fontSize: 20, height: 25 },
  tabIconActive: { color: "#65745D" },
  tabLabel: { color: "#AAA69B", fontSize: 10, marginTop: 2 },
  tabLabelActive: { color: "#65745D", fontWeight: "800" },
  catalogContent: { paddingHorizontal: 22, paddingTop: 22, paddingBottom: 35 },
  catalogHeading: { color: "#292A24", fontSize: 23, fontWeight: "800" },
  catalogSub: { color: "#999486", fontSize: 12, marginTop: 8, marginBottom: 20 },
  chapterRow: { minHeight: 62, backgroundColor: "#FFFFFF", borderRadius: 13, paddingHorizontal: 16, paddingVertical: 12, marginBottom: 10, flexDirection: "row", alignItems: "center", justifyContent: "space-between" },
  chapterRowActive: { borderWidth: 1, borderColor: "#829078", backgroundColor: "#F0F2EC" },
  chapterRowTitle: { color: "#383A32", fontSize: 14, fontWeight: "600", flex: 1 },
  chapterRowMeta: { color: "#87917E", fontSize: 10, marginLeft: 8 },
  catalogDisclaimer: { color: "#A09B8E", fontSize: 11, lineHeight: 18, marginTop: 10 },
  readerSettings: { maxHeight: 300, backgroundColor: "#FFFFFF", borderTopWidth: 1, borderTopColor: "#EEECE5", paddingHorizontal: 14, paddingVertical: 9 },
  readerSettingRow: { minHeight: 38, flexDirection: "row", alignItems: "center", gap: 8, flexWrap: "wrap" },
  settingsLabel: { color: "#777368", fontSize: 11 },
  fontButton: { paddingVertical: 8, paddingHorizontal: 12, borderRadius: 12, backgroundColor: "#EEF0E9" },
  fontButtonText: { color: "#65745D", fontWeight: "800", fontSize: 12 },
  fontSizeValue: { color: "#45453D", fontSize: 12, minWidth: 18, textAlign: "center" },
  themeButton: { paddingVertical: 8, paddingHorizontal: 13, borderRadius: 12, backgroundColor: "#EEF0E9" },
  modeButtonActive: { backgroundColor: "#DDE5D6", borderWidth: 1, borderColor: "#8A9A7C" },
  readerBottomBar: { minHeight: 64, backgroundColor: "#FFFFFF", borderTopWidth: 1, borderTopColor: "#EEECE5", paddingHorizontal: 10, flexDirection: "row", justifyContent: "space-between", alignItems: "center" },
  chapterNavButton: { paddingVertical: 10, paddingHorizontal: 7 },
  chapterNavText: { color: "#65745D", fontSize: 11, fontWeight: "700" },
  disabledText: { color: "#C5C2B9" },
  nightCard: { backgroundColor: "#2B2F29", borderColor: "#3A4038" },
  nightText: { color: "#E6E3D9" },
  nightMuted: { color: "#A9AA9F" },
  readerHeader: { height: 54, paddingHorizontal: 20, flexDirection: "row", alignItems: "center", justifyContent: "space-between" },
  backText: { color: "#68765F", fontSize: 15, fontWeight: "600" },
  readerHeaderTitle: { color: "#777368", fontSize: 12 },
  headerAction: { color: "#68765F", fontSize: 15, fontWeight: "700" },
  readerContent: { paddingHorizontal: 27, paddingTop: 45, paddingBottom: 50 },
  chapterLabel: { color: "#9B9688", fontSize: 12, letterSpacing: 1, textAlign: "center" },
  readerTitle: { color: "#2B2C25", fontSize: 25, fontWeight: "800", textAlign: "center", marginTop: 18, marginBottom: 42 },
  readerParagraph: { color: "#45453D", fontSize: 18, lineHeight: 34, letterSpacing: 0.4 },
  readerFooter: { flexDirection: "row", justifyContent: "space-between", marginTop: 55 },
  muted: { color: "#A09B8E", fontSize: 11 },
  playerBar: { minHeight: 60, backgroundColor: "#FFFFFF", borderTopWidth: 1, borderTopColor: "#EEECE5", paddingHorizontal: 18, flexDirection: "row", justifyContent: "space-between", alignItems: "center" },
  playerHint: { color: "#6F6B61", fontSize: 12, fontWeight: "700" },
  playerSub: { color: "#AAA69B", fontSize: 10, marginTop: 4 },
  playerButton: { paddingVertical: 10, paddingHorizontal: 15, backgroundColor: "#EEF0E9", borderRadius: 20 },
  playerAction: { color: "#65745D", fontWeight: "800", fontSize: 12 },
});
