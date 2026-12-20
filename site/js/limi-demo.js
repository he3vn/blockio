// Simple client-side list and filter for limi's blocked & allowed sites
(function () {
  var apps = [
    { name: "X / Twitter", domain: "x.com", status: "limited", icon: "media/apps/x.svg" },
    { name: "Instagram", domain: "instagram.com", status: "limited", icon: "media/apps/instagram.svg" },
    { name: "TikTok", domain: "tiktok.com", status: "limited", icon: "media/apps/tiktok.svg" },
    { name: "Reddit", domain: "reddit.com", status: "limited", icon: "media/apps/reddit.svg" },
    { name: "Discord", domain: "discord.com", status: "limited", icon: "media/apps/discord.svg" },
    { name: "YT Shorts", domain: "youtube.com/shorts", status: "limited", icon: "media/apps/youtube.svg" },
    { name: "Facebook", domain: "facebook.com", status: "limited", icon: "media/apps/facebook.svg" },
    { name: "Snapchat", domain: "snapchat.com", status: "limited", icon: "media/apps/snapchat.svg" },
    { name: "Steam", domain: "steamcommunity.com", status: "limited", icon: "media/apps/steam.svg" },
    { name: "Twitch", domain: "twitch.tv", status: "allowed", icon: "media/apps/twitch.svg" },
    { name: "Kick", domain: "kick.com", status: "allowed", icon: "media/apps/kick.svg" }
  ];

  var grid = document.getElementById("limi-app-grid");
  var buttons = document.querySelectorAll("[data-limi-filter]");
  if (!grid || !buttons.length) return;

  function render(filter) {
    grid.innerHTML = "";
    for (var i = 0; i < apps.length; i++) {
      var app = apps[i];
      if (filter !== "all" && app.status !== filter) continue;

      var card = document.createElement("div");
      card.className = "limi-card";

      var badgeClass = app.status === "allowed" ? "limi-card__badge--allowed" : "limi-card__badge--blocked";
      var badgeText = app.status === "allowed" ? "allowed" : "10m / day";

      card.innerHTML =
        '<div class="limi-card__top">' +
          '<img class="limi-card__icon" src="' + app.icon + '" alt="' + app.name + ' icon" loading="lazy">' +
          '<span class="limi-card__badge mono ' + badgeClass + '">' + badgeText + '</span>' +
        '</div>' +
        '<div class="limi-card__name">' + app.name + '</div>' +
        '<div class="limi-card__domain mono">' + app.domain + '</div>';

      grid.appendChild(card);
    }
  }

  for (var j = 0; j < buttons.length; j++) {
    buttons[j].addEventListener("click", function () {
      var filter = this.getAttribute("data-limi-filter");
      for (var k = 0; k < buttons.length; k++) {
        buttons[k].classList.remove("is-active");
      }
      this.classList.add("is-active");
      render(filter);
    });
  }

  render("all");
})();
