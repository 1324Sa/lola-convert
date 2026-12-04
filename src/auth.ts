import { initializeApp } from "firebase/app";
import {
  initializeAuth,
  indexedDBLocalPersistence,
  browserLocalPersistence,
  onAuthStateChanged,
  signInWithEmailAndPassword,
  signOut,
  type User,
} from "firebase/auth";
import { firebaseConfig } from "./config";

export const app = initializeApp(firebaseConfig);
export const auth = initializeAuth(app, { persistence: [indexedDBLocalPersistence, browserLocalPersistence] });
export const watchAuth = (cb: (u: User | null) => void) => onAuthStateChanged(auth, cb);
export const login = (email: string, pw: string) => signInWithEmailAndPassword(auth, email, pw);
export const logout = () => signOut(auth);
