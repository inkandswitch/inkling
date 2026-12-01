import SwiftUI

// The screen that lets you pick which server to load the Inkling web app from. Shown on first launch,
// after a load error, when the web app asks for it (the "selectServer" message), or after a
// force-quit-and-relaunch within 10 seconds.

#Preview {
  @Previewable @StateObject var savedData = SavedData()
  @Previewable @State var error: Error?
  SelectServerView(error: $error).environmentObject(savedData)
}

struct SelectServerView: View {
  @EnvironmentObject var savedData: SavedData
  @Binding var error: Error?

  var body: some View {
    VStack(spacing: 25) {
      Text("Inkling").font(.largeTitle)
      Text("Choose where to load Inkling from").font(.headline).foregroundStyle(.secondary)

      HStack(spacing: 25) {
        ForEach(prodServers, id: \.name) { server in renderServer(server) }
        ForEach(devServers, id: \.name) { server in renderServer(server) }
      }

      HStack {
        TextField("http://my-mac.local:5173", text: $savedData.customURL)
          .textFieldStyle(.roundedBorder)
          .keyboardType(.URL)
          .textInputAutocapitalization(.never)
          .autocorrectionDisabled()
          .frame(width: 360)
          .onSubmit { go(savedData.customURL) }
        Button("Go") { go(savedData.customURL) }
          .buttonStyle(.borderedProminent)
      }

      List {
        Toggle(isOn: $savedData.useCache) {
          Text("Always Load from Cache").font(.headline)
          Text("Enable for offline, disable for updates.").font(.subheadline)
        }
        Toggle(isOn: $savedData.forceHttps) {
          Text("Use HTTPS for Local Development").font(.headline)
          Text("Must be enabled in Vite.").font(.subheadline)
        }
      }
      .listStyle(InsetListStyle())
      .frame(width: 500, height: 160)

      if let error = error {
        Text(error.localizedDescription)
          .foregroundColor(.pink)
          .font(.headline)
          .multilineTextAlignment(.center)
          .frame(maxWidth: 600)
      }
    }
    .padding(40)
  }

  private func go(_ url: String) {
    let trimmed = url.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmed.isEmpty, trimmed != "http://" else { return }
    error = nil
    savedData.url = trimmed
  }

  @ViewBuilder
  private func renderServer(_ server: Server) -> some View {
    Button(server.name) { go(server.url) }
      .buttonStyle(.bordered)
      .font(.title2)
      .foregroundStyle(.primary)
  }
}
