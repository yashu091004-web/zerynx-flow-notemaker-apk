import "react-native-url-polyfill/auto";
import AsyncStorage from "@react-native-async-storage/async-storage";
import { createClient } from "@supabase/supabase-js";

const url = process.env.EXPO_PUBLIC_SUPABASE_URL;
const anon = process.env.EXPO_PUBLIC_SUPABASE_ANON_KEY;

// Settings this build is missing. A build without them shows a clear message instead of a blank screen
// (.env is not uploaded to cloud builds: set them in EAS, see README).
export const missingConfig = [
  !url && "EXPO_PUBLIC_SUPABASE_URL",
  !anon && "EXPO_PUBLIC_SUPABASE_ANON_KEY",
  !process.env.EXPO_PUBLIC_API_URL && "EXPO_PUBLIC_API_URL",
].filter((v): v is string => !!v);

// Login session is kept on the phone, so the user stays logged in between app opens.
export const supabase = createClient(url || "http://not-configured.invalid", anon || "not-configured", {
  auth: {
    storage: AsyncStorage,
    autoRefreshToken: true,
    persistSession: true,
    detectSessionInUrl: false,
  },
});
