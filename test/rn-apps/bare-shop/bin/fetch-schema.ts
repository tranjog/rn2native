// A build script: not app code.
const response = await fetch("https://api.example.dev/schema", { method: "POST" });
console.log(await response.text());
