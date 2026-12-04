module.exports = {
  apps: [
    {
      name: "quantdesk-pro",
      cwd: __dirname,
      script: "dist/boot.js",
      instances: 1,
      exec_mode: "fork",
      autorestart: true,
      max_memory_restart: "1G",
      time: true,
      env: {
        NODE_ENV: "production",
        PORT: 3000,
      },
    },
  ],
};
