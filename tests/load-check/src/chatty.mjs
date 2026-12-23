process.stderr.write("x".repeat(1024 * 1024) + "\n");
throw new Error("chatty failed");
