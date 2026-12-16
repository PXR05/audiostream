import { t } from "elysia";
import { AudioModel } from "../modules/audio/model";
import { AuthModel } from "../modules/auth/model";
import { PlaylistModel } from "../modules/playlist/model";
import { RadioModel } from "../modules/radio/model";
import { UserModel } from "../modules/user/model";
import {
  capabilitiesResponse,
  remoteProviderCapabilitySchema,
} from "./capabilities";
import { healthResponse } from "./version";

export const CONTRACT_SCHEMAS = {
  HealthResponse: healthResponse,
  RemoteProviderCapability: remoteProviderCapabilitySchema,
  CapabilitiesResponse: capabilitiesResponse,
  ErrorResponse: AudioModel.errorResponse,
  MessageResponse: AuthModel.messageResponse,

  RegisterRequest: AuthModel.registerBody,
  LoginRequest: AuthModel.loginBody,
  ChangePasswordRequest: AuthModel.changePasswordBody,
  UserObject: AuthModel.userObject,
  UserInfo: AuthModel.userInfo,
  SessionInfo: AuthModel.sessionInfo,
  AuthResponse: AuthModel.authResponse,
  MeResponse: AuthModel.meResponse,
  UsersListResponse: AuthModel.usersListResponse,
  SessionsListResponse: AuthModel.sessionsListResponse,

  ReplayGain: AudioModel.replayGain,
  AudioMetadata: AudioModel.audioMetadata,
  AudioVariant: AudioModel.audioVariant,
  AudioFile: AudioModel.audioFile,
  AudioListResponse: AudioModel.audioListResponse,
  AudioDetailResponse: AudioModel.audioDetailResponse,
  AudioVariantsResponse: AudioModel.audioVariantsResponse,
  UploadResponse: AudioModel.uploadResponse,
  MultiUploadResponse: AudioModel.multiUploadResponse,
  DeleteResponse: AudioModel.deleteResponse,
  StreamTicketResponse: t.Object({
    ticket: t.String(),
    expiresAt: t.Number(),
  }),
  SearchSuggestion: AudioModel.searchSuggestion,
  SearchSuggestionsResponse: AudioModel.searchSuggestionsResponse,
  LyricsResponse: AudioModel.lyricsResponse,
  YoutubeSearchResult: AudioModel.youtubeSearchResult,
  TidalSearchResult: AudioModel.tidalSearchResult,

  PlaylistItem: PlaylistModel.playlistItem,
  Playlist: PlaylistModel.playlist,
  PlaylistDetail: PlaylistModel.playlistDetail,
  PlaylistCreateResponse: PlaylistModel.createResponse,
  PlaylistUpdateResponse: PlaylistModel.updateResponse,
  PlaylistListResponse: PlaylistModel.listResponse,
  PlaylistDetailResponse: PlaylistModel.detailResponse,
  PlaylistAddItemResponse: PlaylistModel.addItemResponse,
  PlaylistRemoveItemResponse: PlaylistModel.removeItemResponse,
  AddPlaylistItemRequest: PlaylistModel.addItemBody,
  ReorderPlaylistItemRequest: PlaylistModel.reorderBody,

  RadioResponse: RadioModel.radioResponse,
  RadioStatusResponse: RadioModel.radioStatusResponse,

  SettingItem: UserModel.settingItem,
  SettingsListResponse: UserModel.settingsListResponse,
  SettingResponse: UserModel.settingResponse,
  UpsertSettingRequest: UserModel.upsertSettingBody,
} as const;
