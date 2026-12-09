/** Minutes to wait after each failed attempt (mail and webhooks). After the last one the attempt is marked failed. */
export const RETRY_MINUTES = [1, 5, 15, 30, 60, 120, 240, 480];
