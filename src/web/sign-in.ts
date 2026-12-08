const form = document.getElementById("sign-in-form") as HTMLFormElement;
const login = document.getElementById("login-name") as HTMLInputElement;
const passwordInput = document.getElementById("login-password") as HTMLInputElement;
const submit = document.getElementById("sign-in-submit") as HTMLButtonElement;
const error = document.getElementById("sign-in-error")!;
const next = new URLSearchParams(location.search).get("next");
const destination = next === "/settings" || next === "/insights" ? next : "/";

form.addEventListener("submit", async (event) => {
  event.preventDefault();
  if (submit.disabled) return;
  submit.disabled = true;
  error.textContent = "";
  const { value } = passwordInput;
  const body = JSON.stringify({ name: login.value.trim(), password: value });
  passwordInput.value = "";
  try {
    const response = await fetch("/api/auth/session", {
      method: "POST", credentials: "same-origin", headers: { "content-type": "application/json" }, body,
    });
    if (response.status === 204) {
      location.replace(destination);
      return;
    }
    if (response.status === 401) error.textContent = "The login name or password is incorrect.";
    else if (response.status === 429) error.textContent = "Too many sign-in requests. Wait a moment and try again.";
    else error.textContent = "Sign-in couldn’t be completed. Try again.";
  } catch {
    error.textContent = "Sign-in couldn’t be completed. Try again.";
  }
  submit.disabled = false;
  passwordInput.focus();
});

submit.disabled = false;
