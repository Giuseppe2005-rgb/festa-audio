const express = require("express");
const app = express();

const PORT = process.env.PORT || 3000;

app.use(express.static("public"));

app.get("/api/stato", (req, res) => {
  res.json({
    progetto: "Festa Audio",
    stato: "Online",
    gruppo: "Festa"
  });
});

app.listen(PORT, "0.0.0.0", () => {
  console.log(`Festa Audio avviato sulla porta ${PORT}`);
});
