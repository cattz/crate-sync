import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { api, type BulkRenameParams, type MergePlaylistsParams, type PlaylistMeta } from "./client.js";

export function usePlaylists() {
  return useQuery({ queryKey: ["playlists"], queryFn: api.getPlaylists });
}

export function usePlaylist(id: string) {
  return useQuery({ queryKey: ["playlist", id], queryFn: () => api.getPlaylist(id) });
}

export function useRenamePlaylist() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id, name }: { id: string; name: string }) => api.renamePlaylist(id, name),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["playlists"] });
      qc.invalidateQueries({ queryKey: ["playlist"] });
    },
  });
}

export function useUpdatePlaylistMeta() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id, meta }: { id: string; meta: PlaylistMeta }) => api.updatePlaylistMeta(id, meta),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["playlists"] });
      qc.invalidateQueries({ queryKey: ["playlist"] });
    },
  });
}

export function useDeletePlaylist() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => api.deletePlaylist(id),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["playlists"] });
    },
  });
}

export function useBulkRename() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (params: BulkRenameParams) => api.bulkRename(params),
    onSuccess: (_data, variables) => {
      if (!variables.dryRun) {
        qc.invalidateQueries({ queryKey: ["playlists"] });
        qc.invalidateQueries({ queryKey: ["playlist"] });
      }
    },
  });
}

export function useBulkUpdateTags() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (params: { playlistIds: string[]; addTags: string[]; removeTags: string[] }) =>
      api.bulkUpdateTags(params),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["playlists"] });
      qc.invalidateQueries({ queryKey: ["playlist"] });
    },
  });
}

export function useMergePlaylists() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (params: MergePlaylistsParams) => api.mergePlaylists(params),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["playlists"] });
      qc.invalidateQueries({ queryKey: ["playlist"] });
    },
  });
}

export function useSyncPlaylists() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: api.syncPlaylists,
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["playlists"] });
      qc.invalidateQueries({ queryKey: ["status"] });
    },
  });
}

export function useImportPlaylist() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: api.importPlaylist,
    onSuccess: () => qc.invalidateQueries({ queryKey: ["playlists"] }),
  });
}

export function usePushPlaylist() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (params: { id: string; confirmed?: boolean }) =>
      api.pushPlaylist(params.id, { confirmed: params.confirmed }),
    // A first push links the playlist to a new Spotify ID
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["playlists"] });
      qc.invalidateQueries({ queryKey: ["playlist"] });
    },
  });
}

export function useCreateLexiconPlaylist() {
  return useMutation({
    mutationFn: (id: string) => api.createLexiconPlaylist(id),
  });
}

export function useRepairPlaylist() {
  return useMutation({
    mutationFn: (params: { id: string }) =>
      api.repairPlaylist(params.id),
  });
}

export function useCreateRepaired() {
  return useMutation({
    mutationFn: ({ id, acceptReview }: { id: string; acceptReview: string[] }) =>
      api.createRepaired(id, acceptReview),
  });
}

export function useAcceptRepair() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id, repairedSpotifyId }: { id: string; repairedSpotifyId: string }) =>
      api.acceptRepair(id, repairedSpotifyId),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["playlists"] });
      qc.invalidateQueries({ queryKey: ["playlist"] });
      qc.invalidateQueries({ queryKey: ["playlist-tracks"] });
    },
  });
}

export function usePullPlaylist() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => api.pullPlaylist(id),
    onSuccess: (_data, id) => {
      qc.invalidateQueries({ queryKey: ["playlist-tracks", id] });
      qc.invalidateQueries({ queryKey: ["playlist", id] });
    },
  });
}

export function usePlaylistTracks(id: string) {
  return useQuery({ queryKey: ["playlist-tracks", id], queryFn: () => api.getPlaylistTracks(id) });
}

// Review hooks

export function useReviewPending() {
  return useQuery({ queryKey: ["review-pending"], queryFn: api.getReviewPending });
}

export function useReviewStats() {
  return useQuery({
    queryKey: ["review-stats"],
    queryFn: api.getReviewStats,
    refetchInterval: 10000,
  });
}

export function useConfirmReview() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => api.confirmReview(id),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["review-pending"] });
      qc.invalidateQueries({ queryKey: ["review-stats"] });
      qc.invalidateQueries({ queryKey: ["matches"] });
      qc.invalidateQueries({ queryKey: ["track-lifecycle"] });
    },
  });
}

export function useRejectReview() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => api.rejectReview(id),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["review-pending"] });
      qc.invalidateQueries({ queryKey: ["review-stats"] });
      qc.invalidateQueries({ queryKey: ["matches"] });
      qc.invalidateQueries({ queryKey: ["downloads"] });
      qc.invalidateQueries({ queryKey: ["track-lifecycle"] });
      qc.invalidateQueries({ queryKey: ["track-rejections"] });
    },
  });
}

export function useAssignReview() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id, track }: { id: string; track: import("./client.js").LexiconSearchTrack }) =>
      api.assignReview(id, track),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["review-pending"] });
      qc.invalidateQueries({ queryKey: ["review-stats"] });
      qc.invalidateQueries({ queryKey: ["matches"] });
      qc.invalidateQueries({ queryKey: ["downloads"] });
    },
  });
}

export function useRevalidateMatches() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: () => api.revalidateMatches(),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["review-pending"] });
      qc.invalidateQueries({ queryKey: ["review-stats"] });
      qc.invalidateQueries({ queryKey: ["matches"] });
    },
  });
}

export function useBulkConfirmReviews() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (ids: string[]) => api.bulkConfirmReviews(ids),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["review-pending"] });
      qc.invalidateQueries({ queryKey: ["review-stats"] });
      qc.invalidateQueries({ queryKey: ["matches"] });
    },
  });
}

export function useBulkRejectReviews() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (ids: string[]) => api.bulkRejectReviews(ids),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["review-pending"] });
      qc.invalidateQueries({ queryKey: ["review-stats"] });
      qc.invalidateQueries({ queryKey: ["matches"] });
      qc.invalidateQueries({ queryKey: ["downloads"] });
    },
  });
}

// Match hooks

export function useMatches(status?: string) {
  return useQuery({ queryKey: ["matches", status], queryFn: () => api.getMatches(status) });
}

// Download hooks

export function useDownloads(status?: string) {
  return useQuery({
    queryKey: ["downloads", status],
    queryFn: () => api.getDownloads(status),
    refetchInterval: 5000,
  });
}

export function useRecentDownloads() {
  return useQuery({
    queryKey: ["recent-downloads"],
    queryFn: api.getRecentDownloads,
    staleTime: 30_000,
  });
}

export function useClearDownloads() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (status: "done" | "failed") => api.clearDownloads(status),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["downloads"] });
    },
  });
}

export function useDeleteDownloadFile() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => api.deleteDownloadFile(id),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["downloads"] });
    },
  });
}

export function useCleanEmptyDirs() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: api.cleanEmptyDirs,
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["downloads"] });
    },
  });
}

export function useRescueOrphanDownloads() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: api.rescueOrphanDownloads,
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["jobs"] });
      qc.invalidateQueries({ queryKey: ["job-stats"] });
      qc.invalidateQueries({ queryKey: ["downloads"] });
    },
  });
}

export function useMatchingStats() {
  return useQuery({ queryKey: ["matching-stats"], queryFn: api.getMatchingStats });
}

export function useMatchingLabels(limit = 50) {
  return useQuery({
    queryKey: ["matching-labels", limit],
    queryFn: () => api.getMatchingLabels(limit),
  });
}

export function useRunMatcherEval() {
  return useMutation({ mutationFn: api.runMatcherEval });
}

export function useVerifyLibrary() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (scope: "unverified" | "suspect" | "all" = "unverified") =>
      api.verifyLibrary(scope),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["jobs"] });
      qc.invalidateQueries({ queryKey: ["job-stats"] });
      qc.invalidateQueries({ queryKey: ["downloads"] });
      qc.invalidateQueries({ queryKey: ["review"] });
    },
  });
}

// Wishlist

export function useWishlist() {
  return useQuery({
    queryKey: ["wishlist"],
    queryFn: api.getWishlist,
    refetchInterval: 10_000,
  });
}

export function useRemoveFromWishlist() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => api.removeFromWishlist(id),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["wishlist"] });
      qc.invalidateQueries({ queryKey: ["downloads"] });
    },
  });
}

export function useShelved() {
  return useQuery({ queryKey: ["shelved"], queryFn: api.getShelved, refetchInterval: 30_000 });
}

export function useRetryShelved() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (ids: string[]) => api.retryShelved(ids),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["shelved"] });
      qc.invalidateQueries({ queryKey: ["wishlist"] });
      qc.invalidateQueries({ queryKey: ["downloads"] });
    },
  });
}

export function useHeldRequeues() {
  return useQuery({ queryKey: ["held-requeues"], queryFn: api.getHeldRequeues, refetchInterval: 15_000 });
}

export function useReleaseHeldRequeues() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (playlists: { playlistId: string | null; count: number }[]) => api.releaseHeldRequeues(playlists),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["held-requeues"] });
      qc.invalidateQueries({ queryKey: ["wishlist"] });
      qc.invalidateQueries({ queryKey: ["downloads"] });
      qc.invalidateQueries({ queryKey: ["jobs"] });
    },
  });
}

export function useRetryWishlistItem() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => api.retryWishlistItem(id),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["wishlist"] });
      qc.invalidateQueries({ queryKey: ["downloads"] });
      qc.invalidateQueries({ queryKey: ["jobs"] });
      qc.invalidateQueries({ queryKey: ["job-stats"] });
    },
  });
}

export function useWishlistRun() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: api.runWishlist,
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["jobs"] });
      qc.invalidateQueries({ queryKey: ["job-stats"] });
    },
  });
}

// Status hooks

export function useStatus() {
  return useQuery({ queryKey: ["status"], queryFn: api.getStatus });
}

export function useConfig() {
  return useQuery({ queryKey: ["config"], queryFn: api.getConfig });
}

export function useUpdateConfig() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: api.updateConfig,
    onSuccess: () => qc.invalidateQueries({ queryKey: ["config"] }),
  });
}

export function useStartSpotifyLogin() {
  return useMutation({
    mutationFn: api.startSpotifyLogin,
  });
}

export function useSpotifyAuthStatus(enabled: boolean) {
  const qc = useQueryClient();
  return useQuery({
    queryKey: ["spotify-auth-status"],
    queryFn: api.getSpotifyAuthStatus,
    enabled,
    refetchInterval: enabled ? 2000 : false,
    select: (data) => {
      if (data.authenticated) {
        qc.invalidateQueries({ queryKey: ["status"] });
      }
      return data;
    },
  });
}

export function useSpotifyLogout() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: api.spotifyLogout,
    onSuccess: () => qc.invalidateQueries({ queryKey: ["status"] }),
  });
}

export function useConnectSoulseek() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (params: { slskdUrl: string; slskdApiKey: string }) =>
      api.connectSoulseek(params),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["status"] }),
  });
}

export function useDisconnectSoulseek() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: api.disconnectSoulseek,
    onSuccess: () => qc.invalidateQueries({ queryKey: ["status"] }),
  });
}

// Sync hooks

export function useSyncTrack() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (trackId: string) => api.syncTrack(trackId),
    onSuccess: (_data, trackId) => {
      qc.invalidateQueries({ queryKey: ["track-lifecycle", trackId] });
      qc.invalidateQueries({ queryKey: ["matches"] });
    },
  });
}

export function useStartSync() {
  return useMutation({
    mutationFn: (playlistId: string) => api.startSync(playlistId),
  });
}

export function useBulkSync() {
  return useMutation({
    mutationFn: (playlistIds: string[]) => api.bulkSync(playlistIds),
  });
}

export function useDryRunSync() {
  return useMutation({
    mutationFn: (playlistId: string) => api.dryRunSync(playlistId),
  });
}

// Track lifecycle

export function useTrackLifecycle(id: string) {
  return useQuery({
    queryKey: ["track-lifecycle", id],
    queryFn: () => api.getTrackLifecycle(id),
    enabled: !!id,
  });
}

export function useTrackRejections(id: string) {
  return useQuery({
    queryKey: ["track-rejections", id],
    queryFn: () => api.getTrackRejections(id),
    enabled: !!id,
  });
}

// Job hooks

export function useJobs(params?: { type?: string; status?: string; limit?: number }) {
  return useQuery({
    queryKey: ["jobs", params],
    queryFn: () => api.getJobs(params),
    refetchInterval: 3000,
  });
}

export function useJob(id: string) {
  return useQuery({
    queryKey: ["job", id],
    queryFn: () => api.getJob(id),
    refetchInterval: 3000,
  });
}

export function useJobStats() {
  return useQuery({
    queryKey: ["job-stats"],
    queryFn: api.getJobStats,
    refetchInterval: 5000,
  });
}

export function useRetryJob() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => api.retryJob(id),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["jobs"] });
      qc.invalidateQueries({ queryKey: ["job-stats"] });
    },
  });
}

export function useCancelJob() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => api.cancelJob(id),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["jobs"] });
      qc.invalidateQueries({ queryKey: ["job-stats"] });
    },
  });
}

export function useRetryAllJobs() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (type?: string) => api.retryAllJobs(type),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["jobs"] });
      qc.invalidateQueries({ queryKey: ["job-stats"] });
    },
  });
}

export function useClearJobs() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (status: "done" | "failed") => api.clearJobs(status),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["jobs"] });
      qc.invalidateQueries({ queryKey: ["job-stats"] });
    },
  });
}
