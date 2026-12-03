const ENGLISH = {
  startUnlinked: chatId => `Your Telegram chat ID is ${chatId}. Enter it in Cshell Profile to link this private chat.`,
  linkedStart: 'Account linked. Use /menu to choose an account action.',
  linkedMenu: 'Choose an account action.',
  linkedSuccess: 'Account linked. Use /account to view your account details.',
  invalidCode: 'Invalid or expired code. Request a new one from Cshell.',
  rateLimited: 'Too many attempts. Try again later.',
  authExpired: 'Authorization expired. Sign in to Cshell and authorize this bot again.',
  accountTitle: 'Account',
  idLabel: 'ID',
  emailLabel: 'Email',
  statusLabel: 'Status',
  balanceLabel: 'Balance',
  roleLabel: 'Role',
  accountButton: 'Account',
  unlinkButton: 'Unlink',
  unlinkConfirm: 'Unlink this Telegram chat from your Cshell account?',
  confirmUnlinkButton: 'Confirm unlink',
  cancelButton: 'Cancel',
  unlinkCancelled: 'Unlink cancelled.',
  unlinked: 'Account unlinked.',
  noLinkedAccount: 'No linked account.',
  staleConfirmation: 'This confirmation expired. Open /menu to start a new unlink request.',
  temporaryError: 'Cshell account service is temporarily unavailable. Try again later.',
  statusActive: 'active',
  statusInactive: 'inactive',
  statusDisabled: 'disabled',
  roleUser: 'user',
  roleAdmin: 'admin',
};

const RUSSIAN = {
  startUnlinked: chatId => `Ваш Telegram chat ID: ${chatId}. Укажите его в профиле Cshell, чтобы привязать этот личный чат.`,
  linkedStart: 'Аккаунт привязан. Используйте /menu, чтобы выбрать действие.',
  linkedMenu: 'Выберите действие с аккаунтом.',
  linkedSuccess: 'Аккаунт привязан. Используйте /account, чтобы просмотреть данные аккаунта.',
  invalidCode: 'Недействительный или просроченный код. Запросите новый в Cshell.',
  rateLimited: 'Слишком много попыток. Повторите позже.',
  authExpired: 'Авторизация истекла. Войдите в Cshell и снова авторизуйте этого бота.',
  accountTitle: 'Аккаунт',
  idLabel: 'ID',
  emailLabel: 'Почта',
  statusLabel: 'Статус',
  balanceLabel: 'Баланс',
  roleLabel: 'Роль',
  accountButton: 'Аккаунт',
  unlinkButton: 'Отвязать',
  unlinkConfirm: 'Отвязать этот чат Telegram от аккаунта Cshell?',
  confirmUnlinkButton: 'Подтвердить отвязку',
  cancelButton: 'Отмена',
  unlinkCancelled: 'Отвязка отменена.',
  unlinked: 'Аккаунт отвязан.',
  noLinkedAccount: 'Нет привязанного аккаунта.',
  staleConfirmation: 'Подтверждение устарело. Откройте /menu, чтобы запросить отвязку снова.',
  temporaryError: 'Сервис аккаунта Cshell временно недоступен. Повторите попытку позже.',
  statusActive: 'активен',
  statusInactive: 'неактивен',
  statusDisabled: 'отключён',
  roleUser: 'пользователь',
  roleAdmin: 'администратор',
};

export const catalog = { en: ENGLISH, ru: RUSSIAN };

export function resolveLocale(languageCode) {
  if (typeof languageCode !== 'string') return 'en';
  const primary = languageCode.trim().toLowerCase().split(/[-_]/, 1)[0];
  return primary === 'ru' ? 'ru' : 'en';
}

const STATUS_KEYS = { active: 'statusActive', inactive: 'statusInactive', disabled: 'statusDisabled' };
const ROLE_KEYS = { user: 'roleUser', admin: 'roleAdmin' };

function localizedKnown(locale, value, keys) {
  if (value == null || value === '') return '—';
  if (locale === 'ru' && typeof value === 'string') {
    const key = keys[value.toLowerCase()];
    if (key) return RUSSIAN[key];
  }
  return String(value);
}

export function localizeStatus(locale, value) {
  return localizedKnown(locale, value, STATUS_KEYS);
}

export function localizeRole(locale, value) {
  return localizedKnown(locale, value, ROLE_KEYS);
}
